import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const NS = "navigation";
const VERSION = "1.0.0";
const LEAFLET_VERSION = "1.9.4";
const USER_AGENT = `degoog-navigation/${VERSION} (+https://github.com/EthanC/degoog-extensions)`;

const MAX_QUERY_CHARS = 160;
const MAX_TOKENS = 20;
const MAX_BARE_WORDS = 5;
const MAX_EXPLICIT_WORDS = 8;
const MAX_LEAD_WORDS = 8;
const MAX_ADDRESS_WORDS = 10;
const MAX_ADDRESS_COMMAS = 3;

// /api/slots cuts a slot off after 10 s and /api/slots/glance never does, so the panel is built by 8.5 s.
const EXECUTE_BUDGET_MS = 8500;
let executeBudget = EXECUTE_BUDGET_MS;
// How long the slot waits for the finished card before it paints a skeleton instead.
const PEEK_MS = 150;
let peekMs = PEEK_MS;
const PENDING_MS = 60_000;
const PENDING_LIMIT = 200;
const GEOCODE_TIMEOUT_MS = 4000;
const ROUTE_TIMEOUT_MS = 6000;
const TILE_TIMEOUT_MS = 8000;
const MIN_REQUEST_MS = 800;
const GEOCODE_CACHE_MS = 24 * 3600 * 1000;
const ROUTE_CACHE_MS = 6 * 3600 * 1000;
const HOUR_MS = 3600 * 1000;
const TOKEN_TTL_MS = 6 * HOUR_MS;
const TILE_MIN_CACHE_MS = 7 * 24 * 3600 * 1000;
const TILE_MAX_CACHE_MS = 30 * 24 * 3600 * 1000;
const TILE_MAX_BYTES = 1024 * 1024;
const TILE_CACHE_BYTES = 48 * 1024 * 1024;
const TILE_CONCURRENCY = 6;
const TILE_QUEUE = 64;
const MAX_GEOMETRY = 32 * 1024;
const CANDIDATES_PER_SIDE = 5;
const RESULTS_PER_LOOKUP = 8;
const LOCAL_CACHE_LIMIT = 1000;
const ZOOM_RANGE = 4;

// Uncached upstream requests allowed per minute across all visitors. The slot endpoint is public, so this
// stops a flood of unique searches from turning into a flood of requests to the public services.
const GEOCODE_BUDGET_PER_MINUTE = 60;
const ROUTE_BUDGET_PER_MINUTE = 60;
const TILE_BUDGET_PER_MINUTE = 600;

// Nominatim and the FOSSGIS routing servers allow one request per second for the whole application.
const GATED_HOSTS = new Set(["nominatim.openstreetmap.org", "routing.openstreetmap.de", "router.project-osrm.org"]);
const GATE_SPACING_MS = 1000;
const GATE_QUEUE = 12;

const GEOCODERS = {
  photon: { name: "Photon", url: "https://photon.komoot.io", site: "https://photon.komoot.io/" },
  nominatim: { name: "Nominatim", url: "https://nominatim.openstreetmap.org", site: "https://nominatim.org/" },
};
const DEFAULT_ROUTER = "https://routing.openstreetmap.de/routed-{profile}/route/v1/driving";
const DEFAULT_TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const DEFAULT_ATTRIBUTION = "© OpenStreetMap contributors";
// Part of every cache key, so answers cached by an older version of the lookup logic are not reused.
const CACHE_VERSION = 6;
// Without a road route, a direct flight is estimated: airliner cruise speed plus time for taxi, climb and
// descent. Shorter trips (a ferry, most likely) only get the straight-line distance.
const FLIGHT_MIN_M = 80_000;
const FLIGHT_SPEED_KMH = 800;
const FLIGHT_EXTRA_S = 30 * 60;
const FLIGHT_ARC_POINTS = 64;
const MODES = ["car", "bike", "foot"];
const MODE_ICONS = { car: "fa-car", bike: "fa-bicycle", foot: "fa-walking", plane: "fa-plane" };
const OSM_ENGINES = { car: "fossgis_osrm_car", bike: "fossgis_osrm_bike", foot: "fossgis_osrm_foot" };
const PHOTON_LANGS = new Set(["en", "de", "fr", "it"]);
const IMPERIAL_REGIONS = new Set(["US", "GB", "LR", "MM"]);

// Photon puts towns and cities in its "city" and "district" layers (Tokyo is a place=province there), so
// those count, except for places too small to be what a bare "a to b" search means.
const SMALL_PLACES = new Set(["hamlet", "isolated_dwelling", "farm", "locality", "neighbourhood", "quarter", "allotments", "plot", "square", "city_block"]);
// Nominatim address types that count as a town or city for a bare "a to b" search.
const SETTLEMENT_TYPES = new Set(["city", "town", "village", "suburb", "borough", "municipality"]);

let template = "";
let pluginFetch = null;
let readFile = null;
let apiBase = "";
const SECRET = randomBytes(32);
const settings = {
  geocoder: "photon",
  geocoderUrl: GEOCODERS.photon.url,
  routerUrl: DEFAULT_ROUTER,
  tileUrl: DEFAULT_TILES,
  tileAttribution: DEFAULT_ATTRIBUTION,
  units: "auto",
  bareTriggers: true,
  showMap: true,
};

let clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

// ---------------------------------------------------------------- helpers

const _esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\{\{/g, "&#123;&#123;");

const _t = (key, vars, locale) => {
  const translate = slot.t;
  if (typeof translate !== "function") return `${NS}.${key}`;
  return String(translate(`${NS}.${key}`, vars, locale));
};

const _render = (data) => template.replace(/\{\{(\w+)\}\}/g, (_, key) => data[key] ?? "");

const _remember = (cache, key, value, limit) => {
  cache.delete(key);
  if (cache.size >= limit) cache.delete(cache.keys().next().value);
  cache.set(key, value);
  return value;
};

const _flag = (value, fallback) => {
  const text = String(value ?? "").trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  return fallback;
};

const _hash = (text) => createHash("sha256").update(text).digest("hex");

const _withTimeout = async (ms, work) => {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new Error("timeout"));
    }, ms);
  });
  try {
    return await Promise.race([work(controller?.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const _safeLocale = (locale) => {
  const candidate = String(locale || "").trim();
  if (!candidate) return "en";
  try {
    new Intl.NumberFormat(candidate);
    return candidate;
  } catch {
    return "en";
  }
};

/** An http(s) address without credentials or fragment, as typed (placeholders such as {z} stay unescaped). */
const _serviceUrl = (value, fallback, placeholders = []) => {
  const text = String(value ?? "").trim().replace(/\/+$/, "");
  if (!text) return fallback;
  if (!/^https?:\/\/[^\s"<>\\^`|]+$/i.test(text)) return fallback;
  try {
    const url = new URL(text);
    if (url.username || url.password || url.hash || !url.hostname) return fallback;
  } catch {
    return fallback;
  }
  return placeholders.every((name) => text.includes(`{${name}}`)) ? text : fallback;
};

const _hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
};

// ---------------------------------------------------------------- query parsing

const FOLD_CHARS = { ł: "l", ß: "ss", ø: "o", æ: "ae", œ: "oe", đ: "d", ı: "i", þ: "th", ð: "d" };
const FOLD_WORDS = { st: "saint", ste: "sainte", mt: "mount", ft: "fort" };

/** Folds a name for comparison: case, accents, apostrophes, periods and common abbreviations are ignored. */
const _fold = (text) =>
  String(text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/[łßøæœđıþð]/g, (ch) => FOLD_CHARS[ch])
    .replace(/['‘’ʼ`.]/g, "")
    .replace(/[-_/,]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .map((word) => FOLD_WORDS[word] ?? word)
    .join(" ");

const _words = (text) => text.split(" ").filter(Boolean);

// Words that never start or end a place name in a search, plus words that mark a different kind of
// "x to y" search (conversions, tickets, idioms). Checked on the first and last word of each side only,
// so names such as "frankfurt am main" and "rio de janeiro" still pass.
const STOPWORDS = new Set(
  _words(
    "a an the this that these those my your his her its our their me you him them us i we they it he she " +
      "of in on at by for with from into onto over under about as and or but nor so if than then " +
      "is are was were be been being am do does did have has had will would can could should may might must shall " +
      "not no yes how what why when where who which whom whose vs versus via up down out off back too very just also " +
      "convert conversion converter change switch upgrade migrate migration translate translation translator compare " +
      "comparison welcome guide intro introduction way ways step steps learn add export import copy paste move moving " +
      "movers send connect link get go going want need love listen talk say kill meet make cart home work scratch " +
      "production return transfer upload download sync cast stream mirror print save train trains flight flights fly " +
      "bus buses ferry plane planes ticket tickets fare fares cheap price prices cost uber lyft taxi amtrak shuttle " +
      "hotel hotels vacation holiday shipping ship mail call calls time times trip zero hero rags riches",
  ),
);

// Whole sides that are almost never places: units, currencies, file formats, languages, days and similar.
// This only saves lookups; execute() still drops anything that isn't a town or city.
const NON_PLACES = new Set(
  _words(
    "inch inches cm mm meter meters metre metres feet ft yard yards mile miles km kilometer kilometers kilometre " +
      "kilometres kg kilogram kilograms lb lbs pound pounds ounce ounces oz gram grams liter liters litre litres " +
      "gallon gallons cup cups celsius fahrenheit kelvin mph kph kmh byte bytes kb mb gb tb bit bits " +
      "usd eur gbp jpy cad aud chf cny inr btc eth dollar dollars euro euros yen rupee rupees bitcoin " +
      "pdf word docx doc excel xlsx csv json xml html markdown md txt text jpg jpeg png gif webp svg mp3 mp4 wav " +
      "mov avi mkv heic epub mobi ppt pptx powerpoint zip rar " +
      "python java javascript typescript js ts ruby rust golang php perl swift kotlin scala haskell cpp csharp sql " +
      "bash powershell english spanish french german italian portuguese chinese japanese korean russian arabic " +
      "hindi dutch latin greek turkish polish swedish android iphone ipad ios windows mac macos linux ubuntu pc " +
      "xbox playstation ps4 ps5 tv phone laptop computer speech voice audio video image images photo photos binary " +
      "decimal hex hexadecimal octal ascii unicode roman numerals number numbers words letters uppercase lowercase " +
      "monday tuesday wednesday thursday friday saturday sunday january february march april june july " +
      "august september october november december morning afternoon evening night noon midnight today tomorrow " +
      "yesterday pm dawn dusk black white red blue green yellow purple pink gray grey gold silver start finish " +
      "beginning end top bottom head toe life death dust ashes birth heaven hell earth moon mars space sky " +
      "shop shops store stores mall market repair rental rentals parts rack lock helmet " +
      "school church bed class gym office hospital park beach",
  ),
);

// Words that mean the search is about more than one trip or a comparison, wherever they appear.
const INNER_STOPWORDS = new Set(["via", "vs", "versus", "then", "or"]);

const ALIASES = new Map([
  ["nyc", "new york"],
  ["sf", "san francisco"],
  ["la", "los angeles"],
  ["dc", "washington dc"],
]);
const THE_PLACES = new Set(["the hague", "the bronx", "the woodlands", "the dalles", "the villages", "the colony"]);

const MODE_WORDS = { car: "car", driving: "car", drive: "car", walking: "foot", walk: "foot", foot: "foot" };
for (const word of ["bike", "biking", "bicycle", "cycling", "cycle"]) MODE_WORDS[word] = "bike";

// Leading phrases: what they mean for the rest of the query. "plain" expects "a to b", "to" expects
// "b from a", "between" expects "a and b", and "far" takes "a to b" or "b from a".
const LEADS = new Map();
const _lead = (phrase, kind, extra = {}) => {
  if (!LEADS.has(phrase)) LEADS.set(phrase, { kind, mode: null, units: null, phrase, ...extra });
};
const _leadSet = (head, extra = {}, plainKind = "plain") => {
  _lead(head, plainKind, extra);
  _lead(`${head} from`, "plain", extra);
  _lead(`${head} to`, "to", extra);
  _lead(`${head} between`, "between", extra);
};

const MODE_PREFIXES = [
  ["", null],
  ["driving ", "car"],
  ["drive ", "car"],
  ["car ", "car"],
  ["walking ", "foot"],
  ["walk ", "foot"],
  ["cycling ", "bike"],
  ["biking ", "bike"],
  ["bike ", "bike"],
  ["bicycle ", "bike"],
];
for (const [prefix, mode] of MODE_PREFIXES) {
  for (const head of ["directions", "route", "distance", "time", "travel time"]) {
    if (!prefix && head === "time") continue;
    _leadSet(`${prefix}${head}`, { mode }, head === "distance" ? "far" : "plain");
  }
}
for (const head of ["fastest route", "best route", "road trip", "trip", "map", "navigate", "navigation", "travel distance"]) {
  _leadSet(head);
}
for (const [verb, mode] of [
  ["drive", "car"],
  ["driving", "car"],
  ["walk", "foot"],
  ["walking", "foot"],
  ["cycle", "bike"],
  ["cycling", "bike"],
  ["bike", "bike"],
  ["biking", "bike"],
  ["get", null],
  ["getting", null],
  ["go", null],
  ["going", null],
  ["travel", null],
  ["traveling", null],
  ["travelling", null],
  ["commute", null],
]) {
  _lead(`${verb} from`, "plain", { mode });
}
_lead("from", "plain");
// A mode word in front ("bike chicago to denver") picks the mode. It is no keyword like "directions":
// the trip is read like a bare "a to b", so "bike shop to …" stays a normal search.
for (const [word, mode] of [
  ["drive", "car"],
  ["driving", "car"],
  ["car", "car"],
  ["bike", "bike"],
  ["biking", "bike"],
  ["bicycle", "bike"],
  ["cycle", "bike"],
  ["cycling", "bike"],
  ["walk", "foot"],
  ["walking", "foot"],
  ["fly", "plane"],
  ["flying", "plane"],
  ["flight", "plane"],
  ["flights", "plane"],
  ["plane", "plane"],
]) {
  _lead(word, "plain", { mode, soft: true });
}
for (const head of ["flight", "flights", "fly", "flying", "flight time", "flying time"]) {
  _lead(`${head} from`, "plain", { mode: "plane" });
  _lead(`${head} between`, "between", { mode: "plane" });
}
for (const head of ["how to get", "how do i get", "how do you get", "how can i get", "best way to get", "fastest way to get"]) {
  _lead(`${head} from`, "plain");
  _lead(`${head} to`, "to");
}
for (const [head, kind] of [
  ["how far", "far"],
  ["how far is", "far"],
  ["how far away is", "far"],
  ["how far is it from", "plain"],
  ["how far from", "plain"],
  ["how far is it to", "to"],
  ["how far to", "to"],
  ["how far is it between", "between"],
  ["how far between", "between"],
]) {
  _lead(head, kind);
}
for (const [verb, mode] of [
  ["drive", "car"],
  ["walk", "foot"],
  ["bike", "bike"],
  ["cycle", "bike"],
  ["get", null],
]) {
  _lead(`how long to ${verb} from`, "plain", { mode });
  _lead(`how long does it take to ${verb} from`, "plain", { mode });
}
for (const [noun, mode] of [
  ["drive", "car"],
  ["walk", "foot"],
  ["ride", "bike"],
]) {
  _lead(`how long is the ${noun} from`, "plain", { mode });
  _lead(`how long is the ${noun} between`, "between", { mode });
}
_lead("how long from", "plain");
for (const [verb, mode] of [
  ["drive", "car"],
  ["walk", "foot"],
  ["bike", "bike"],
  ["cycle", "bike"],
  ["get", null],
  ["fly", "plane"],
]) {
  _lead(`how long to ${verb} to`, "to", { mode });
  _lead(`how long does it take to ${verb} to`, "to", { mode });
}
for (const [noun, mode] of [
  ["drive", "car"],
  ["walk", "foot"],
  ["ride", "bike"],
  ["flight", "plane"],
]) {
  _lead(`how long is the ${noun} to`, "to", { mode });
}
for (const head of ["take me", "get me", "bring me", "commute", "eta"]) _lead(`${head} to`, "to");
_lead("how long does it take from", "plain");
for (const [unit, units] of [
  ["miles", "imperial"],
  ["km", "metric"],
  ["kilometers", "metric"],
  ["kilometres", "metric"],
  ["hours", null],
]) {
  _lead(`how many ${unit} from`, "plain", { units });
  _lead(`how many ${unit} is it from`, "plain", { units });
  _lead(`how many ${unit} between`, "between", { units });
  _lead(`how many ${unit} is`, "far", { units });
  _lead(`how many ${unit} to`, "to", { units });
}
for (const what of ["what is", "whats"]) {
  for (const [prefix, mode] of MODE_PREFIXES.slice(0, 2).concat([["walking ", "foot"], ["cycling ", "bike"]])) {
    _lead(`${what} the ${prefix}distance from`, "plain", { mode });
    _lead(`${what} the ${prefix}distance between`, "between", { mode });
    _lead(`${what} the ${prefix}distance to`, "to", { mode });
  }
}

// Trailing phrases: words after the destination that name a mode, a unit or the kind of answer.
const TRAILS = new Map();
const _trail = (phrase, extra = {}) => TRAILS.set(phrase, { mode: null, units: null, ...extra });
for (const phrase of [
  "distance",
  "directions",
  "route",
  "routes",
  "map",
  "route map",
  "trip",
  "road trip",
  "travel time",
  "travel distance",
  "journey",
  "how far",
]) {
  _trail(phrase);
}
for (const [mode, phrases] of Object.entries({
  car: "by car|car|drive|driving|drive time|driving time|driving distance|driving directions|driving route|drive distance",
  bike: "by bike|by bicycle|bike|biking|cycling|by cycle|bike route|cycling route|cycling directions|cycling distance|biking distance|bike directions|bike distance|cycling time|biking time",
  foot: "on foot|by foot|walking|walk|walking distance|walking directions|walking route|walking time",
  plane: "by plane|by air|flight|flight time|flying|flying time",
})) {
  for (const phrase of phrases.split("|")) _trail(phrase, { mode });
}
for (const [phrase, units] of [
  ["in km", "metric"],
  ["km", "metric"],
  ["in kilometers", "metric"],
  ["kilometers", "metric"],
  ["in kilometres", "metric"],
  ["kilometres", "metric"],
  ["in miles", "imperial"],
  ["miles", "imperial"],
  ["mi", "imperial"],
  ["in mi", "imperial"],
]) {
  _trail(phrase, { units });
}

const BARE_TOKEN_RX = /^\p{L}[\p{L}\p{M}.'-]*$/u;
const EXPLICIT_TOKEN_RX = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}.'/-]*$/u;

const _normalize = (query) =>
  String(query ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\s*(?:→|⟶|➔|➜|->|=>)\s*/g, " to ")
    .replace(/\s+[-–—]{1,2}\s+/g, " to ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[?!.。]+$/, "")
    .replace(/\s*,\s*/g, " , ")
    .trim();

/** The longest phrase from the table at the start (or end) of the words, with its length. */
const _matchPhrase = (table, words, atEnd) => {
  for (let len = Math.min(MAX_LEAD_WORDS, words.length - 1); len >= 1; len -= 1) {
    const slice = atEnd ? words.slice(words.length - len) : words.slice(0, len);
    const hit = table.get(slice.map(_fold).join(" "));
    if (hit) return { ...hit, len };
  }
  return null;
};

// Street words in addresses: "123 main street", "12 rue de rivoli", "hauptstraße 5".
const STREET_WORDS = new Set(
  _words(
    "street st avenue ave av road rd boulevard blvd drive dr lane ln way court ct place pl terrace ter parkway pkwy " +
      "highway hwy circle cir square sq plaza trail trl broadway alley row crescent close grove gardens mews loop pike " +
      "rue avenue chemin allée boulevard quai calle avenida carrer rua via viale corso piazza strada ulica ul",
  ),
);
const STREET_SUFFIX_RX = /(?:straße|strasse|str\.?|weg|gasse|platz|allee|damm|ufer|ring|straat|laan|gracht|plein|vej|gade|gatan|vägen|väg)$/u;
const HOUSE_RX = /^\d{1,5}[a-z]?(?:[-/]\d{1,5}[a-z]?)?$/u;

/**
 * A house number next to a street word: "123 something street chicago il", or "hauptstraße 5 berlin".
 * That is evidence enough of an address to look it up without a keyword such as "directions".
 */
const _isAddress = (plain) => {
  const words = plain.map((word) => word.replace(/[.,]+$/, ""));
  if (words.length < 2) return false;
  const streetLike = (word) => STREET_WORDS.has(word) || STREET_SUFFIX_RX.test(word);
  if (HOUSE_RX.test(words[0]) && words.slice(1).some(streetLike)) return true;
  return words.some((word, i) => i + 1 < words.length && streetLike(word) && HOUSE_RX.test(words[i + 1]));
};

// Postcodes: US ZIP codes (and ZIP+4), UK postcodes ("sw1a 1aa") and Canadian ones ("m5v 3l9").
const POSTCODES = [
  { country: "us", rx: /^\d{5}(?:-\d{4})?$/ },
  { country: "gb", rx: /^[a-z]{1,2}\d[a-z\d]? ?\d[a-z]{2}$/ },
  { country: "ca", rx: /^[a-z]\d[a-z] ?\d[a-z]\d$/ },
];

/** The country a postcode's format belongs to, or null. US-style numbers can also be German or French. */
const _postcodeCountry = (words) => {
  if (words.length > 2) return null;
  const text = words.join(" ");
  return POSTCODES.find(({ rx }) => rx.test(text))?.country ?? null;
};

// An airport by its IATA code: "LAX", typed in capitals, or "lax airport". A lowercase three-letter word
// stays a place name, so "dog to cat" never becomes Dongola to New Bight. Only codes of airports with
// scheduled service count (data/airports.tsv, from OurAirports), so "ABC to XYZ" is no flight.
const AIRPORT_WORDS = new Set(["airport", "airfield", "intl", "international"]);
const AIRPORT_FILE = "data/airports.tsv";
let airports = new Map();

// Time-zone abbreviations. Some are airport codes too (IST is Istanbul, MST Maastricht, ICT Wichita), but
// on their own they mean the zone, as in "PST to London" or "IST to EST". With the word airport or a
// flight word ("flights to IST") they are airports.
const TIME_ZONE_CODES = new Set(
  _words(
    "pst pdt mst mdt cst cdt est edt akst akdt hst hdt utc gmt bst ist cet cest eet eest wet jst kst aest aedt " +
      "acst acdt awst nzst nzdt sgt hkt msk ict pht wib sast",
  ),
);

// ISO 4217 currency codes. Several are airport codes too (MAD is Madrid, HNL Honolulu, STN Stansted), so
// one is still an airport, but two together are a conversion: "MXN to BRL", "MAD to EUR".
const CURRENCY_CODES = new Set(
  _words(
    "aed afn all amd ang aoa ars aud awg azn bam bbd bdt bgn bhd bif bmd bnd bob brl bsd btn bwp byn bzd cad " +
      "cdf chf clp cny cop crc cuc cup cve czk djf dkk dop dzd egp ern etb eur fjd fkp gbp gel ghs gip gmd gnf " +
      "gtq gyd hkd hnl hrk htg huf idr ils inr iqd irr isk jmd jod jpy kes kgs khr kmf kpw krw kwd kyd kzt lak " +
      "lbp lkr lrd lsl lyd mad mdl mga mkd mmk mnt mop mru mur mvr mwk mxn myr mzn nad ngn nio nok npr nzd omr " +
      "pab pen pgk php pkr pln pyg qar ron rsd rub rwf sar sbd scr sdg sek sgd shp sle sll sos srd ssp stn svc " +
      "syp szl thb tjs tmt tnd top try ttd twd tzs uah ugx usd uyu uzs ves vnd vuv wst xaf xcd xcg xdr xof xpf " +
      "xsu yer zar zmw zwg zwl btc eth",
  ),
);

/** The bundled airports by lowercase IATA code. */
const _parseAirports = (text) => {
  const byCode = new Map();
  for (const line of String(text).split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [code, name, lat, lon, cc, state = "", city = ""] = line.replace(/\r$/, "").split("\t");
    const row = { code, name, lat: Number(lat), lon: Number(lon), cc, state, city };
    if (!/^[A-Z]{3}$/.test(code) || !name || !_validPoint(row.lat, row.lon)) continue;
    byCode.set(code.toLowerCase(), row);
  }
  return byCode;
};

const _airportSide = (words, codes, flight) => {
  const rest = words.filter((word) => !AIRPORT_WORDS.has(word));
  if (rest.length !== 1 || !/^[a-z]{3}$/.test(rest[0])) return null;
  const code = rest[0];
  if (!airports.has(code) || ALIASES.has(code) || STOPWORDS.has(code)) return null;
  if (rest.length === words.length) {
    if (!codes.has(code)) return null;
    // "PST to EST" and "PNG to JPG" mean something else, unless the search is about flying.
    if (!flight && (TIME_ZONE_CODES.has(code) || NON_PLACES.has(code))) return null;
  }
  return { text: code.toUpperCase(), key: code, airport: true };
};

/** A validated side of the trip, or null. */
const _side = (words, explicit, pairedWithAddress = false, codes = new Set(), flight = false) => {
  if (!words.length) return null;
  const airport = _airportSide(words, codes, flight);
  if (airport) return airport;
  // Three capitals that are no airport's code are an acronym ("ABC to XYZ", "CMYK to RGB"), and a time
  // zone is no place ("PST to London").
  if (words.length === 1 && ((codes.has(words[0]) && !ALIASES.has(words[0])) || TIME_ZONE_CODES.has(words[0]))) return null;
  if (words[0] === "," || words[words.length - 1] === ",") return null;
  const plain = words.filter((word) => word !== ",");
  const commas = words.length - plain.length;
  const postcodeCountry = _postcodeCountry(plain);
  if (postcodeCountry) {
    const code = plain.join(" ").toUpperCase();
    return { text: code, key: _fold(code), postcode: true, country: postcodeCountry };
  }
  // Next to an address, a house number and a street name are enough: "… to 100 n state".
  const full = _isAddress(plain);
  const address =
    full ||
    (pairedWithAddress && plain.length >= 2 && HOUSE_RX.test(plain[0]) && !plain.slice(1).some((word) => NON_PLACES.has(_fold(word))));
  if (commas > (address ? MAX_ADDRESS_COMMAS : 1)) return null;
  const limit = address ? MAX_ADDRESS_WORDS : explicit ? MAX_EXPLICIT_WORDS : MAX_BARE_WORDS;
  if (plain.length > limit) return null;
  const rx = explicit || address ? EXPLICIT_TOKEN_RX : BARE_TOKEN_RX;
  if (!plain.every((word) => rx.test(word))) return null;
  const text = words.join(" ").replace(/ , /g, ", ");
  const folded = _fold(text);
  // Addresses go to the geocoder as typed; the word rules below are for place names.
  if (address) return { text, key: folded, address: true, ...(full ? {} : { paired: true }) };
  if (ALIASES.has(folded)) return { text: ALIASES.get(folded), key: _fold(ALIASES.get(folded)) };
  if (NON_PLACES.has(folded)) return null;
  const comma = words.indexOf(",");
  const head = comma > 0 ? words.slice(0, comma) : words;
  const first = _fold(head[0]);
  const last = _fold(plain[plain.length - 1]);
  if (head.some((word) => INNER_STOPWORDS.has(_fold(word)))) return null;
  if (STOPWORDS.has(first) && !THE_PLACES.has(folded)) return null;
  // A state code at the end may also be a word ("bloomington in", "portland or").
  if (comma < 0 && STOPWORDS.has(last) && !(plain.length > 1 && REGION_CODES.has(last))) return null;
  if (folded.replace(/[^\p{L}]/gu, "").length < 3) return null;
  return { text, key: folded };
};

const _indexesOf = (words, word) => words.flatMap((w, i) => (w === word ? [i] : []));

/** Splits the remaining words into origin and destination, or null. */
const _split = (words, kind) => {
  const tos = _indexesOf(words, "to");
  const froms = _indexesOf(words, "from");
  const ands = _indexesOf(words, "and");
  if (kind === "between") {
    if (tos.length || froms.length || ands.length !== 1) return null;
    return [words.slice(0, ands[0]), words.slice(ands[0] + 1)];
  }
  const reversed = () => (froms.length === 1 && !tos.length ? [words.slice(froms[0] + 1), words.slice(0, froms[0])] : null);
  if (kind === "to") return reversed();
  if (kind === "far" && froms.length) return reversed();
  if (froms.length || tos.length !== 1) return null;
  return [words.slice(0, tos[0]), words.slice(tos[0] + 1)];
};

// The visitor's own position, for searches that name only a destination ("distance to chicago").
const HERE = Object.freeze({ here: true, text: "", key: "\u0000here" });
// Lead phrases whose destination can stand alone: "distance to x", "directions to x", "how far is x".
const HERE_KINDS = new Set(["to", "far"]);
// Words for the visitor's position as one end of the trip: "distance from here to chicago".
const HERE_WORDS = new Set(["here", "me", "my location", "current location", "my current location", "my position", "where i am"]);

// Mode words that can start a trip from here ("drive to chicago"); nouns such as "car to cash" or
// "flights to boston" can't.
const HERE_VERBS = new Set(["drive", "driving", "walk", "walking", "bike", "biking", "cycle", "cycling", "fly", "flying"]);

// "Trip to rome" and "map to the stars" name a destination without asking how to get there.
const NO_HERE = new Set(["trip to", "road trip to", "map to", "time to"]);

/** The query after the lead phrase, with up to `strips` trailing phrases removed, or null. */
const _parseWords = (words, lead, strips, codes) => {
  let rest = words;
  let mode = lead?.mode ?? null;
  let units = lead?.units ?? null;
  let trailed = false;
  for (let i = 0; i < strips && rest.length > 2; i += 1) {
    const trail = _matchPhrase(TRAILS, rest, true);
    if (!trail) return null;
    trailed = true;
    rest = rest.slice(0, rest.length - trail.len);
    mode = trail.mode ?? mode;
    units = trail.units ?? units;
  }
  const explicit = Boolean(lead) && !lead.soft;
  const flight = mode === "plane";
  const hereTo = (words) => {
    if (["to", "from", "and"].some((w) => words.includes(w))) return null;
    // Read like a bare place name (addresses still pass), since the visitor is asked for their position.
    const to = _side(words, false, false, codes, flight);
    return to ? { from: HERE, to, mode, units, explicit, here: true } : null;
  };
  // A mode word, then "to" and a destination: "drive to chicago".
  if (lead?.soft && rest[0] === "to" && HERE_VERBS.has(lead.phrase)) return hereTo(rest.slice(1));
  const parts = _split(rest, lead ? lead.kind : "plain");
  if (!parts) {
    // Only a destination, after a phrase that asks how to get there: from the visitor's position.
    if (!explicit || !HERE_KINDS.has(lead.kind) || NO_HERE.has(lead.phrase)) return null;
    return hereTo(rest);
  }
  // "From here to chicago", "chicago from here".
  if (HERE_WORDS.has(_fold(parts[0].join(" ")))) return hereTo(parts[1]);
  if (HERE_WORDS.has(_fold(parts[1].join(" ")))) return null;
  // Two currency codes are a conversion, even when both are airport codes too ("MAD to HNL").
  const currency = (words) => words.length === 1 && CURRENCY_CODES.has(words[0]);
  if (!flight && currency(parts[0]) && currency(parts[1])) return null;
  const side = (words, paired) => _side(words, explicit, paired, codes, flight);
  let from = side(parts[0], false);
  let to = side(parts[1], false);
  if (from?.address && !to?.address) to = side(parts[1], true) ?? to;
  if (to?.address && !from?.address) from = side(parts[0], true) ?? from;
  // Two house numbers and street names without street words: "300 s college … to 107 s indiana …".
  if (!from?.address && !to?.address && [parts[0], parts[1]].every((words) => words.length >= 2 && HOUSE_RX.test(words[0]))) {
    const a = side(parts[0], true);
    const b = side(parts[1], true);
    if (a && b) [from, to] = [a, b];
  }
  if (!from || !to || from.key === to.key) return null;
  // "10000 to 20000" is a range of numbers, not two ZIP codes.
  const round = (side) => side.postcode && /^\d+00$/.test(side.key);
  if (from.postcode && to.postcode && (round(from) || round(to))) return null;
  // "12345 to 54321" without a word such as distance, before or after, is more often about numbers than
  // ZIP codes.
  const number = (side) => side.postcode && /^\d/.test(side.key);
  if (!explicit && !trailed && number(from) && number(to)) return null;
  const precise = (side) => side.address || side.postcode || side.airport;
  if (!explicit && !settings.bareTriggers && !(precise(from) && precise(to))) return null;
  return { from, to, mode, units, explicit };
};

const _parseQueryUncached = (query) => {
  const raw = String(query ?? "");
  if (raw.length > MAX_QUERY_CHARS) return null;
  const normal = _normalize(raw);
  if (!normal) return null;
  let words = normal.split(" ");
  if (words.length > MAX_TOKENS) return null;
  const lead = _matchPhrase(LEADS, words, false);
  if (lead) words = words.slice(lead.len);
  // Three capital letters on their own are airport codes ("Chicago to LAX").
  const codes = new Set((raw.match(/(?<![\p{L}\p{N}])\p{Lu}{3}(?![\p{L}\p{N}])/gu) ?? []).map((code) => code.toLowerCase()));
  // Trailing words are read as a mode or unit first ("… walking", "… in km"). When that leaves no valid
  // trip, they may belong to the destination after all ("… 456 ocean drive").
  // A side that is an address only because the other one is ("… to 100 n state") is the weakest
  // reading: "… to 456 ocean drive" keeps "drive" in the street rather than reading it as the mode.
  let fallback = null;
  for (let strips = 2; strips >= 0; strips -= 1) {
    const parsed = _parseWords(words, lead, strips, codes);
    if (!parsed) continue;
    if (!parsed.from.paired && !parsed.to.paired) return parsed;
    fallback ??= parsed;
  }
  return fallback;
};

let lastQuery = null;
let lastParse = null;

const _parseQuery = (query) => {
  if (query === lastQuery) return lastParse;
  lastParse = _parseQueryUncached(query);
  lastQuery = query;
  return lastParse;
};

// ---------------------------------------------------------------- caches, budgets and gates

const _makeStore = (shared) => {
  const local = new Map();
  return {
    async get(key) {
      if (shared) {
        try {
          const entry = await shared.get(key);
          return entry && typeof entry === "object" && entry.expires > clock.now() ? entry : null;
        } catch {
          return null;
        }
      }
      const entry = local.get(key);
      return entry && entry.expires > clock.now() ? entry : null;
    },
    async set(key, value, ttl) {
      const entry = { value, expires: clock.now() + ttl };
      if (shared) {
        try {
          await shared.set(key, entry, ttl);
        } catch {
          // A cache that is down only costs another lookup.
        }
        return;
      }
      _remember(local, key, entry, LOCAL_CACHE_LIMIT);
    },
    clear() {
      local.clear();
    },
  };
};

let geocodeStore = _makeStore(null);
let routeStore = _makeStore(null);
const inflight = new Map();

const _useCache = (ctx, namespace, ttl) => {
  try {
    if (typeof ctx?.useCache !== "function") return null;
    const cache = ctx.useCache(namespace, ttl);
    return cache && typeof cache.get === "function" && typeof cache.set === "function" ? cache : null;
  } catch {
    return null;
  }
};

const budgets = {
  geocode: { limit: GEOCODE_BUDGET_PER_MINUTE, start: 0, used: 0 },
  route: { limit: ROUTE_BUDGET_PER_MINUTE, start: 0, used: 0 },
  tile: { limit: TILE_BUDGET_PER_MINUTE, start: 0, used: 0 },
};

const budgetLeft = (name) => {
  const budget = budgets[name];
  return clock.now() - budget.start >= 60_000 || budget.used < budget.limit;
};

const _takeBudget = (name) => {
  const budget = budgets[name];
  const now = clock.now();
  if (now - budget.start >= 60_000) {
    budget.start = now;
    budget.used = 0;
  }
  if (budget.used >= budget.limit) return false;
  budget.used += 1;
  return true;
};

const gates = new Map();

/**
 * Waits for this request's turn on a public host that allows one request per second. False when the
 * queue is full or the turn would come too late for the caller's deadline; the turn is then not taken.
 */
const _gate = async (host, deadline) => {
  if (!GATED_HOSTS.has(host)) return true;
  const gate = gates.get(host) ?? { next: 0, waiting: 0 };
  gates.set(host, gate);
  const now = clock.now();
  const start = Math.max(now, gate.next);
  if (start + MIN_REQUEST_MS > deadline) return false;
  if (start > now && gate.waiting >= GATE_QUEUE) return false;
  gate.next = start + GATE_SPACING_MS;
  if (start <= now) return true;
  gate.waiting += 1;
  try {
    await clock.sleep(start - now);
  } finally {
    gate.waiting -= 1;
  }
  return true;
};

/**
 * Runs a lookup once per key: cached values first, then a request already in flight, then a new one.
 * The returned promise never rejects. A lookup that fails resolves undefined and is not cached, and one
 * that sets `state.partial` (a follow-up request was refused or failed) is shown but not cached either.
 */
const _cached = async (store, key, ttl, work) => {
  const hit = await store.get(key);
  if (hit) return hit.value;
  if (inflight.has(key)) return inflight.get(key);
  const pending = (async () => {
    try {
      const state = { partial: false };
      const value = await work(state);
      if (value !== undefined && !state.partial) await store.set(key, value, ttl);
      return value;
    } catch {
      return undefined;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, pending);
  return pending;
};

// Geocoding has to finish by the deadline, since routing waits for it. A route request that has started may
// outlive the deadline (clamp off): the panel stops waiting, and the answer still fills the cache.
// `onFail` hears about failures that are the server's: an error, a bad answer or a full timeout. A request
// refused by a gate or cut short by the deadline says nothing about the server.
const _fetchJson = async (url, fetcher, timeoutMs, deadline, clamp = true, onFail = null) => {
  const host = _hostOf(url);
  if (!(await _gate(host, deadline))) return undefined;
  const ms = clamp ? Math.min(timeoutMs, deadline - clock.now()) : timeoutMs;
  if (ms < MIN_REQUEST_MS / 2) return undefined;
  const failed = () => {
    onFail?.();
    return undefined;
  };
  try {
    return await _withTimeout(ms, async (signal) => {
      const response = await fetcher(url, { signal, headers: { Accept: "application/json", "User-Agent": USER_AGENT } });
      if (!response) return failed();
      // OSRM answers "no route" with a 400 and a JSON body.
      if (!response.ok && response.status !== 400) return failed();
      const body = await response.json();
      return body && typeof body === "object" ? body : failed();
    });
  } catch (error) {
    if (error?.message !== "timeout" || ms >= timeoutMs) onFail?.();
    throw error;
  }
};

// ---------------------------------------------------------------- geocoding

const US_STATES = {
  al: "Alabama", ak: "Alaska", az: "Arizona", ar: "Arkansas", ca: "California", co: "Colorado",
  ct: "Connecticut", de: "Delaware", dc: "District of Columbia", fl: "Florida", ga: "Georgia", hi: "Hawaii",
  id: "Idaho", il: "Illinois", in: "Indiana", ia: "Iowa", ks: "Kansas", ky: "Kentucky", la: "Louisiana", me: "Maine",
  md: "Maryland", ma: "Massachusetts", mi: "Michigan", mn: "Minnesota", ms: "Mississippi", mo: "Missouri",
  mt: "Montana", ne: "Nebraska", nv: "Nevada", nh: "New Hampshire", nj: "New Jersey", nm: "New Mexico",
  ny: "New York", nc: "North Carolina", nd: "North Dakota", oh: "Ohio", ok: "Oklahoma", or: "Oregon",
  pa: "Pennsylvania", ri: "Rhode Island", sc: "South Carolina", sd: "South Dakota", tn: "Tennessee",
  tx: "Texas", ut: "Utah", vt: "Vermont", va: "Virginia", wa: "Washington", wv: "West Virginia",
  wi: "Wisconsin", wy: "Wyoming", pr: "Puerto Rico",
};
const CA_PROVINCES = {
  ab: "Alberta", bc: "British Columbia", mb: "Manitoba", nb: "New Brunswick", nl: "Newfoundland and Labrador",
  ns: "Nova Scotia", nt: "Northwest Territories", nu: "Nunavut", on: "Ontario", pe: "Prince Edward Island",
  qc: "Quebec", sk: "Saskatchewan", yt: "Yukon",
};
const REGION_CODES = new Map(
  [...Object.entries(US_STATES), ...Object.entries(CA_PROVINCES)].map(([code, name]) => [code, _fold(name)]),
);
const COUNTRY_ALIASES = new Map([
  ["usa", "US"],
  ["us", "US"],
  ["united states of america", "US"],
  ["america", "US"],
  ["uk", "GB"],
  ["england", "GB"],
  ["scotland", "GB"],
  ["wales", "GB"],
  ["britain", "GB"],
  ["great britain", "GB"],
]);
const COUNTRY_NAMES = (() => {
  const names = new Map(COUNTRY_ALIASES);
  try {
    const display = new Intl.DisplayNames(["en"], { type: "region" });
    for (let a = 65; a <= 90; a += 1) {
      for (let b = 65; b <= 90; b += 1) {
        const code = String.fromCharCode(a, b);
        let name;
        try {
          name = display.of(code);
        } catch {
          continue;
        }
        if (name && name !== code) names.set(_fold(name), code);
      }
    }
  } catch {
    // Without Intl.DisplayNames only state, province and alias qualifiers work.
  }
  return names;
})();

const REGION_NAMES = new Set(REGION_CODES.values());

const _isQualifier = (key) => REGION_CODES.has(key) || REGION_NAMES.has(key) || COUNTRY_NAMES.has(key);

/** The ways a side can be read: the whole name, or a name plus a trailing state, province or country. */
const _readings = (side) => {
  const readings = [{ name: side.key, qualifier: null }];
  const comma = side.text.indexOf(",");
  if (comma > 0) {
    readings.push({ name: _fold(side.text.slice(0, comma)), qualifier: _fold(side.text.slice(comma + 1)) });
    return readings;
  }
  const words = side.key.split(" ");
  for (let k = 1; k <= 3 && k < words.length; k += 1) {
    const qualifier = words.slice(words.length - k).join(" ");
    if (_isQualifier(qualifier)) readings.push({ name: words.slice(0, words.length - k).join(" "), qualifier });
  }
  return readings;
};

const _qualifies = (candidate, qualifier) => {
  if (!qualifier) return true;
  const state = _fold(candidate.state);
  const county = _fold(candidate.county);
  const country = _fold(candidate.country);
  const cc = String(candidate.cc || "").toUpperCase();
  if (qualifier === state || qualifier === county || qualifier === country) return true;
  if (REGION_CODES.get(qualifier) === state && state) return true;
  return COUNTRY_NAMES.get(qualifier) === cc && Boolean(cc);
};

const _matches = (candidate, readings) =>
  readings.some(({ name, qualifier }) => candidate.names.some((n) => _fold(n) === name) && _qualifies(candidate, qualifier));

const _num = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : NaN;
};

const _validPoint = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

const _photonCandidates = (body) =>
  (Array.isArray(body?.features) ? body.features : [])
    .map((feature) => {
      const p = feature?.properties ?? {};
      const [lon, lat] = Array.isArray(feature?.geometry?.coordinates) ? feature.geometry.coordinates.map(_num) : [];
      const name = typeof p.name === "string" ? p.name.trim() : "";
      return {
        id: `${p.osm_type ?? ""}${p.osm_id ?? ""}`,
        name,
        names: name ? [name] : [],
        lat,
        lon,
        kind: String(p.osm_value ?? ""),
        settlement: (p.type === "city" || p.type === "district") && !SMALL_PLACES.has(String(p.osm_value)),
        state: typeof p.state === "string" ? p.state : "",
        county: typeof p.county === "string" ? p.county : "",
        country: typeof p.country === "string" ? p.country : "",
        cc: typeof p.countrycode === "string" ? p.countrycode.toUpperCase() : "",
        city: typeof p.city === "string" ? p.city : "",
        house: typeof p.housenumber === "string" ? p.housenumber : "",
        postcode: typeof p.postcode === "string" ? p.postcode : "",
        street: typeof p.street === "string" ? p.street : "",
        layer: String(p.type ?? ""),
      };
    })
    .map((c) => (c.name ? c : { ...c, name: _addressLabel(c) }))
    .filter((c) => c.name && _validPoint(c.lat, c.lon));

const _nominatimCandidates = (body) =>
  (Array.isArray(body) ? body : [])
    .map((item) => {
      const address = item?.address ?? {};
      const details = item?.namedetails && typeof item.namedetails === "object" ? item.namedetails : {};
      const kind = String(item?.addresstype ?? item?.type ?? "");
      const name = String(item?.name || details.name || address[kind] || String(item?.display_name ?? "").split(",")[0] || "").trim();
      const names = [name, ...Object.values(details).filter((v) => typeof v === "string")].filter(Boolean);
      return {
        id: `${item?.osm_type ?? ""}${item?.osm_id ?? ""}`,
        name,
        names,
        lat: _num(item?.lat),
        lon: _num(item?.lon),
        kind,
        settlement: SETTLEMENT_TYPES.has(kind),
        state: String(address.state ?? address.province ?? address.region ?? ""),
        county: String(address.county ?? ""),
        country: String(address.country ?? ""),
        cc: String(address.country_code ?? "").toUpperCase(),
        city: String(address.city ?? address.town ?? address.village ?? ""),
        house: String(address.house_number ?? ""),
        street: String(address.road ?? address.pedestrian ?? ""),
        layer: item?.address?.house_number ? "house" : kind,
      };
    })
    .filter((c) => c.name && _validPoint(c.lat, c.lon));

// Countries that write the house number before the street.
const NUMBER_FIRST = new Set(["US", "CA", "GB", "IE", "AU", "NZ", "FR", "LU", "ZA", "IN", "PH", "SG", "MY"]);

/** "123 Main Street" or "Hauptstraße 5", as the country writes it, from a geocoder's address parts. */
const _addressLabel = (c) => {
  if (!c.street) return "";
  if (!c.house) return c.street;
  return NUMBER_FIRST.has(c.cc) ? `${c.house} ${c.street}` : `${c.street} ${c.house}`;
};

const _photonUrl = (base, text, lang, bare) => {
  const params = new URLSearchParams({ q: text, limit: String(RESULTS_PER_LOOKUP), lang });
  if (bare) {
    params.append("layer", "city");
    params.append("layer", "district");
  }
  return `${base}/api/?${params}`;
};

const _nominatimUrl = (base, text, locale, bare) => {
  const params = new URLSearchParams({
    q: text,
    format: "jsonv2",
    limit: String(RESULTS_PER_LOOKUP),
    addressdetails: "1",
    namedetails: "1",
    "accept-language": locale,
  });
  if (bare) params.set("featureType", "settlement");
  return `${base}/search?${params}`;
};

// Searches are phrased in English ("a to b"), so English names come first for languages Photon lacks.
const _photonLang = (locale) => {
  const lang = String(locale).toLowerCase().split("-")[0];
  return PHOTON_LANGS.has(lang) ? lang : "en";
};

/** Keeps candidates that match the side, best first, one per place. */
const _pick = (candidates, side, bare) => {
  const readings = _readings(side);
  const seen = new Set();
  // Without a layer filter a shop called "Chicago" can rank above the city, so towns and cities go first.
  return candidates
    .filter((c) => (!bare || c.settlement) && _matches(c, readings))
    .sort((a, b) => Number(b.settlement) - Number(a.settlement))
    .filter((c) => {
      const key = `${_fold(c.name)}|${_fold(c.state)}|${c.cc}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, CANDIDATES_PER_SIDE)
    .map(({ id, name, lat, lon, state, county, country, cc, kind, city, source, airport }) => ({ id, name, lat, lon, state, county, country, cc, kind, city, source, airport }));
};

/**
 * Both answers for one search, by best rank. A place in both keeps the visitor's language for display and
 * matches on either name.
 */
const _mergeLanguages = (own, other) => {
  const merged = own.map((c, rank) => ({ c: { ...c, names: [...c.names] }, rank }));
  const byId = new Map(merged.filter((m) => m.c.id).map((m) => [m.c.id, m]));
  other.forEach((c, rank) => {
    const same = c.id ? byId.get(c.id) : null;
    if (same) {
      same.c.names.push(...c.names);
      same.rank = Math.min(same.rank, rank);
    } else {
      merged.push({ c, rank });
    }
  });
  return merged
    .map((m, order) => ({ ...m, order }))
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map((m) => m.c);
};

/** The geocoder's best answer for an address, labelled with its street and house number. */
// Street-name words as people abbreviate them, written out for comparison: "100 n state st" and
// "100 North State Street" are the same address.
const STREET_ABBREVIATIONS = {
  n: "north", s: "south", e: "east", w: "west", ne: "northeast", nw: "northwest", se: "southeast", sw: "southwest",
  st: "street", str: "street", ave: "avenue", av: "avenue", rd: "road", dr: "drive", blvd: "boulevard", ln: "lane",
  ct: "court", cir: "circle", pl: "place", pkwy: "parkway", hwy: "highway", ter: "terrace", sq: "square", trl: "trail",
};
const DIRECTIONS = new Set(["north", "south", "east", "west", "northeast", "northwest", "southeast", "southwest"]);
const STREET_TYPES = new Set(
  _words(
    "street avenue road drive boulevard lane court circle place parkway highway terrace square trail way plaza alley " +
      "row crescent close grove gardens mews loop pike",
  ),
);

/** Lowercase words without accents or punctuation, abbreviations written out. */
const _streetWords = (text) =>
  String(text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((word) => STREET_ABBREVIATIONS[word] ?? word);

/** The words that name a street, without its direction and type: "South College Street" is ["college"]. */
const _streetCore = (words) => words.filter((word) => !DIRECTIONS.has(word) && !STREET_TYPES.has(word));

/**
 * How well a geocoder answer fits a typed address, or -1 when it is on another street. Many houses have
 * no number in OpenStreetMap, so the answer may be a shop or the street itself; the typed street name
 * must match ("college" is not "college mall road"), and a matching house number counts most.
 */
const UNIT_WORDS = new Set(["apt", "apartment", "unit", "suite", "ste", "floor", "fl"]);

const _addressScore = (candidate, typed, number) => {
  const street = _streetWords(candidate.street || (candidate.layer === "street" ? candidate.name : ""));
  const core = _streetCore(street);
  if (!core.length || !core.every((word) => typed.includes(word))) return -1;
  // Every typed word that isn't the house number, the answer's town or state, or a unit must be part of
  // the street: in "300 south college street bloomington in", a "South Bloomington Street" elsewhere is
  // not it.
  const stateCode = [...REGION_CODES.entries()].find(([, name]) => name === _fold(candidate.state))?.[0];
  const locality = new Set(_streetWords([candidate.city, candidate.county, candidate.state, stateCode].filter(Boolean).join(" ")));
  const rest = _streetCore(typed).filter((word) => !/^\d/.test(word) && !locality.has(word) && !UNIT_WORDS.has(word));
  if (!rest.every((word) => core.includes(word))) return -1;
  const typedDirections = typed.filter((word) => DIRECTIONS.has(word));
  const directions = street.filter((word) => DIRECTIONS.has(word));
  if (typedDirections.length && directions.length && !directions.some((word) => typedDirections.includes(word))) return -1;
  let score = 0;
  if (number && String(candidate.house).toLowerCase() === number) score += 4;
  if (candidate.layer === "house") score += 1;
  if (candidate.layer === "street") score += 0.5;
  if (directions.some((word) => typedDirections.includes(word))) score += 1;
  if (street.some((word) => STREET_TYPES.has(word) && typed.includes(word))) score += 0.5;
  return score;
};

/** The best answer for an address, or null when none is on the typed street. */
const _matchAddress = (all, side) => {
  const typed = _streetWords(side.text);
  const number = side.text.split(/\s+/).find((word) => HOUSE_RX.test(word))?.toLowerCase() ?? "";
  let best = null;
  for (const candidate of all) {
    const score = _addressScore(candidate, typed, number);
    if (score >= 0 && (!best || score > best.score)) best = { candidate, score };
  }
  if (!best) return null;
  const c = best.candidate;
  const street = c.street || c.name;
  // Without the exact house, the point is on the right street: show the number that was asked for.
  const exact = number && String(c.house).toLowerCase() === number;
  const label = exact ? _addressLabel(c) : number ? _addressLabel({ ...c, house: number, street }) : street;
  const { id, lat, lon, state, county, country, cc, kind, city } = c;
  return { id, name: label || c.name, lat, lon, state, county, country, cc, kind, city, address: true };
};

/** The geocoder's best guess when nothing is on the typed street. */
const _addressFallback = (all) => {
  const best = all.find((c) => c.layer === "house") ?? all.find((c) => c.layer === "street") ?? all[0];
  if (!best) return null;
  const { id, lat, lon, state, county, country, cc, kind, city } = best;
  return { id, name: _addressLabel(best) || best.name, lat, lon, state, county, country, cc, kind, city, address: true };
};

/** "100 n state il" written out as "100 north state illinois", which some geocoders match better. */
const _expandAddress = (text) =>
  text
    .split(/\s+/)
    .map((word) => {
      const bare = word.toLowerCase().replace(/[.,]+$/, "");
      const state = REGION_CODES.has(bare) ? [...Object.entries(US_STATES), ...Object.entries(CA_PROVINCES)].find(([code]) => code === bare)?.[1] : null;
      return state ?? STREET_ABBREVIATIONS[bare] ?? word;
    })
    .join(" ");

/** The country to look a postcode up in: the format's, or the visitor's for ambiguous numbers. */
const _postcodeRegion = (side, locale) => {
  if (side.country !== "us") return side.country;
  try {
    const region = new Intl.Locale(locale).maximize().region;
    return region ? region.toLowerCase() : "us";
  } catch {
    return "us";
  }
};

/** A postcode's area, labelled with the postcode and placed by its town and state. */
const _postcodeCandidate = (c, code) => {
  const { id, lat, lon, state, county, country, cc, kind } = c;
  return { id, name: code, lat, lon, state, county, country, cc, kind, city: c.city, postcode: true };
};

const _lookupPostcode = async (geocoder, base, side, locale, run) => {
  const code = side.text.replace(/\s+/g, " ");
  const country = _postcodeRegion(side, locale);
  const fold = (value) => String(value ?? "").toUpperCase().replace(/\s+/g, "");
  if (geocoder === "nominatim") {
    const params = new URLSearchParams({
      postalcode: code,
      countrycodes: country,
      format: "jsonv2",
      limit: "3",
      addressdetails: "1",
      "accept-language": locale,
    });
    const body = await run(`${base}/search?${params}`);
    if (body === undefined) return undefined;
    const found = (Array.isArray(body) ? body : []).find((item) => fold(item?.address?.postcode) === fold(code));
    if (!found) return [];
    const [c] = _nominatimCandidates([{ ...found, name: code }]);
    return c ? [_postcodeCandidate(c, code)] : [];
  }
  const body = await run(_photonUrl(base, code, _photonLang(locale), false));
  if (body === undefined) return undefined;
  const all = _photonCandidates(body);
  const same = (c) => fold(c.name) === fold(code) || fold(c.postcode) === fold(code);
  const found = all.find((c) => same(c) && c.cc.toLowerCase() === country) ?? all.find(same);
  return found ? [_postcodeCandidate(found, code)] : [];
};

/**
 * One side's places from one geocoder. `state.partial` is set when a follow-up request got no answer, so
 * the result is not cached, and `state.failed` when the server itself failed.
 */
const _lookupWith = async (geocoder, base, side, bare, locale, fetcher, deadline, state = {}) => {
  const onFail = () => {
    state.failed = true;
  };
  const run = (url) => {
    if (!_takeBudget("geocode")) return Promise.resolve(undefined);
    return _fetchJson(url, fetcher, GEOCODE_TIMEOUT_MS, deadline, true, onFail).catch(() => undefined);
  };
  if (side.postcode) return _lookupPostcode(geocoder, base, side, locale, run);
  if (side.address) {
    const search = async (text) => {
      const url =
        geocoder === "nominatim" ? _nominatimUrl(base, text, locale, false) : _photonUrl(base, text, _photonLang(locale), false);
      const body = await run(url);
      if (body === undefined) return undefined;
      return geocoder === "nominatim" ? _nominatimCandidates(body) : _photonCandidates(body);
    };
    const first = await search(side.text);
    if (first === undefined) return undefined;
    let match = _matchAddress(first, side);
    // Nothing on the typed street: try with abbreviations and state codes written out and without the
    // street type (people write "college street" for College Avenue), then without the house number,
    // which finds streets whose houses have no numbers in OpenStreetMap.
    const loose = _expandAddress(side.text)
      .split(/\s+/)
      .filter((word) => !STREET_TYPES.has(word.toLowerCase().replace(/[.,]+$/, "")));
    const withoutNumber = loose.filter((word) => !HOUSE_RX.test(word)).join(" ");
    let missed = false;
    for (const text of [loose.join(" "), withoutNumber]) {
      if (match || text === side.text) continue;
      const more = await search(text);
      if (more === undefined) missed = true;
      else if (more.length) match = _matchAddress(more, side);
    }
    // A search that got no answer might have found the street, so the guess below is not kept.
    if (!match && missed) state.partial = true;
    // A side read as an address only because of the other one must be on a real matching street.
    if (!side.paired) match ??= _addressFallback(first);
    return match ? [match] : [];
  }
  if (geocoder === "nominatim") {
    const body = await run(_nominatimUrl(base, side.text, locale, bare));
    if (body === undefined) return undefined;
    const all = _nominatimCandidates(body);
    const picked = _pick(all, side, bare);
    if (picked.length || bare) return picked;
    return _pick(all.slice(0, 1).map((c) => ({ ...c, names: [side.key] })), side, false);
  }
  const lang = _photonLang(locale);
  const body = await run(_photonUrl(base, side.text, lang, bare));
  if (body === undefined) return undefined;
  const all = _photonCandidates(body);
  const readings = _readings(side);
  // Photon answers with one name per place, in the requested language, so the typed name may be another
  // language's: "köln" comes back as "Cologne", "bern" as "Berne" in French, and "munich" in German finds
  // a village called Munich ahead of the city it calls "München". When the best answer, or a city among
  // the first three, lacks the typed name, ask in English and then in local names, and let each place
  // match any of its names at its best rank.
  const needsMore = (list) => {
    const first = list.filter((c) => !bare || c.settlement).slice(0, 3);
    if (!first.length) return false;
    return !_matches(first[0], readings) || first.some((c) => c.kind === "city" && !_matches(c, readings));
  };
  let candidates = all;
  for (const other of lang === "en" ? ["default"] : ["en", "default"]) {
    if (!needsMore(candidates)) break;
    const more = await run(_photonUrl(base, side.text, other, bare));
    if (more === undefined) state.partial = true;
    else candidates = _mergeLanguages(candidates, _photonCandidates(more));
  }
  const picked = _pick(candidates, side, bare);
  if (picked.length || bare) return picked;
  // A search that asked for directions may name a landmark or an address: take the geocoder's best guess.
  return _pick(all.slice(0, 1).map((c) => ({ ...c, names: [side.key] })), side, false);
};

// The default public Photon server has gone down before. When it fails, places come from the public
// Nominatim server instead (one request per second), and after a few failures within a minute Photon is
// left alone for a few minutes. One error, or a lookup the deadline cut short, doesn't send every visitor
// to Nominatim. A geocoder address set by the admin never falls back, so places only go where the admin
// chose.
const PHOTON_RETRY_MS = 5 * 60 * 1000;
const PHOTON_FAILURES = 3;
const PHOTON_FAILURE_WINDOW_MS = 60_000;
const photonHealth = { failures: 0, since: 0, downUntil: 0 };

const _photonFailed = () => {
  const now = clock.now();
  if (now - photonHealth.since > PHOTON_FAILURE_WINDOW_MS) {
    photonHealth.since = now;
    photonHealth.failures = 0;
  }
  photonHealth.failures += 1;
  if (photonHealth.failures < PHOTON_FAILURES) return;
  photonHealth.downUntil = now + PHOTON_RETRY_MS;
  photonHealth.failures = 0;
};

const _lookupSide = async (side, bare, locale, fetcher, deadline, state = {}) => {
  const tag = (geocoder) => (places) => (Array.isArray(places) ? places.map((place) => ({ ...place, source: geocoder })) : places);
  const canFallBack = settings.geocoder === "photon" && settings.geocoderUrl === GEOCODERS.photon.url;
  const nominatim = () =>
    _lookupWith("nominatim", GEOCODERS.nominatim.url, side, bare, locale, fetcher, deadline, state).then(tag("nominatim"));
  if (canFallBack && photonHealth.downUntil > clock.now()) return nominatim();
  const places = await _lookupWith(settings.geocoder, settings.geocoderUrl, side, bare, locale, fetcher, deadline, state).then(tag(settings.geocoder));
  if (!canFallBack) return places;
  if (!state.failed) {
    photonHealth.failures = 0;
    return places;
  }
  _photonFailed();
  if (places !== undefined || !budgetLeft("geocode")) return places;
  state.failed = false;
  return nominatim();
};

// ---------------------------------------------------------------- built-in cities

// Cities of 100,000 people or more from GeoNames (CC BY 4.0), with their names in the most used languages.
// Plain city names are found here first, without any network request; everything else goes to the geocoder.
const CITY_FILE = "data/cities.tsv";
let cities = null;

/** The city list as rows and a name index ("cologne" and "koln" both lead to Köln). */
const _parseCities = (text) => {
  const rows = [];
  const byName = new Map();
  for (const line of String(text).split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [id, name, lat, lon, cc, state, population, alternates = ""] = line.split("\t");
    const row = { id, name, lat: Number(lat), lon: Number(lon), cc, state, population: Number(population), alternates: alternates ? alternates.split("|") : [] };
    if (!name || !_validPoint(row.lat, row.lon) || !(row.population > 0)) continue;
    const index = rows.push(row) - 1;
    for (const key of new Set([name, ...row.alternates].map(_fold))) {
      const list = byName.get(key);
      if (list) list.push(index);
      else byName.set(key, [index]);
    }
  }
  return rows.length ? { rows, byName } : null;
};

const _countryName = (cc, locale) => {
  try {
    return new Intl.DisplayNames([locale, "en"], { type: "region" }).of(cc) || cc;
  } catch {
    return cc;
  }
};

/**
 * The cities a plain place name can mean, biggest first, or null when the list has none. The name is
 * shown as typed ("Köln" or "Cologne"), and a state or country after it narrows the choice.
 */
const _builtinCities = (side, locale) => {
  if (!cities || side.address || side.postcode || side.airport || side.here) return null;
  const found = new Map();
  for (const { name, qualifier } of _readings(side)) {
    for (const index of cities.byName.get(name) ?? []) {
      const row = cities.rows[index];
      const place = { state: row.state, county: "", country: _countryName(row.cc, "en"), cc: row.cc };
      if (!found.has(index) && _qualifies(place, qualifier)) found.set(index, name);
    }
  }
  if (!found.size) return null;
  return [...found]
    .map(([index, typed]) => {
      const row = cities.rows[index];
      const shown = [row.name, ...row.alternates].find((variant) => _fold(variant) === typed) ?? row.name;
      return {
        id: `gn${row.id}`,
        name: shown,
        lat: row.lat,
        lon: row.lon,
        state: row.state,
        county: "",
        country: _countryName(row.cc, locale),
        cc: row.cc,
        kind: "city",
        population: row.population,
        source: "builtin",
      };
    })
    .sort((a, b) => b.population - a.population)
    .slice(0, CANDIDATES_PER_SIDE);
};

/** The airport for an IATA code, from the bundled list: [] when it has none. */
const _builtinAirport = (side, locale) => {
  const row = airports.get(side.key);
  if (!row) return [];
  const { code, name, lat, lon, cc, state, city } = row;
  return [{ id: `iata${code}`, name, lat, lon, state, county: "", country: _countryName(cc, locale), cc, kind: "aerodrome", city, airport: true, source: "airports" }];
};

/** Up to five places for one side of the trip, best first. [] when none matched, undefined on failure. */
const _resolveSide = (side, bare, locale, fetcher, deadline) => {
  if (side.airport) return Promise.resolve(_builtinAirport(side, locale));
  const builtin = _builtinCities(side, locale);
  if (builtin) return Promise.resolve(builtin);
  const lang = settings.geocoder === "photon" ? _photonLang(locale) : locale;
  // A five-digit postcode is looked up in the visitor's country, so the country is part of the key.
  const region = side.postcode ? _postcodeRegion(side, locale) : "";
  const kind = side.postcode ? "postcode" : side.address ? "address" : bare ? "bare" : "any";
  const key = _hash(`geo|v${CACHE_VERSION}|${settings.geocoder}|${settings.geocoderUrl}|${lang}|${region}|${kind}|${side.text}`);
  return _cached(geocodeStore, key, GEOCODE_CACHE_MS, (state) => _lookupSide(side, bare, locale, fetcher, deadline, state));
};

const _haversine = (a, b) => {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
};

/** Whether a search side names this place's city or state ("… chicago il", "…, Illinois"). */
const _namesLocality = (side, place) => {
  const words = ` ${side.key} `;
  const has = (name) => Boolean(name) && words.includes(` ${_fold(name)} `);
  const stateCode = [...REGION_CODES.entries()].find(([, name]) => name === _fold(place.state))?.[0];
  return has(place.city) || has(place.state) || has(stateCode);
};

/**
 * Two addresses where only one names its city ("233 south wacker drive chicago il to 875 n michigan"):
 * the other is in the same city, so it is looked up again with that city and state added.
 */
const _shareLocality = async (parsed, froms, tos, locale, fetcher, deadline) => {
  const relocate = async (side, sourceSide, source, current) => {
    if (!source || !(source.city || source.state) || !_namesLocality(sourceSide, source)) return current;
    if (current?.length && _namesLocality(side, current[0])) return current;
    const text = [side.text, source.city, source.state].filter(Boolean).join(", ");
    const found = await _resolveSide({ text, key: _fold(text), address: true, paired: side.paired }, false, locale, fetcher, deadline);
    return found?.length ? found : current;
  };
  const [from] = froms ?? [];
  const [to] = tos ?? [];
  return Promise.all([relocate(parsed.from, parsed.to, to, froms), relocate(parsed.to, parsed.from, from, tos)]);
};

// How much a place's size counts when several share a name: a city over a town over a village. Photon
// calls this osm_value (Tokyo is a province, some cities only an administrative boundary); Nominatim calls
// it addresstype.
const PLACE_SIZE = { city: 2, province: 2, administrative: 1.5, town: 1, municipality: 1, borough: 0.75, suburb: 0.5, village: 0.5 };
// With a population (the built-in cities), size grows with it: 1 for 100,000 people, 3 for 10 million.
const _size = (place) => {
  if (place.here) return 2;
  if (place.population) return Math.max(0, Math.log10(place.population) - 4);
  return PLACE_SIZE[place.kind] ?? 0;
};
// The geocoder's order says which place it thinks is meant; the built-in list is only sorted by size.
const _rank = (place, index) => (place.population ? 0 : index);

/**
 * The likeliest pair: the geocoder's ranking, then bigger places ("denver to chicago" means Denver,
 * Colorado, not the village in Iowa that is closer to Chicago), then places in the same country or
 * state, then closeness.
 */
const _pickPair = (froms, tos) => {
  let best = null;
  froms.forEach((from, i) => {
    tos.forEach((to, j) => {
      const metres = _haversine(from, to);
      if (metres < 50) return;
      let score = -(_rank(from, i) + _rank(to, j)) + _size(from) + _size(to);
      if (from.cc && from.cc === to.cc) score += 1;
      if (from.state && from.cc === to.cc && _fold(from.state) === _fold(to.state)) score += 0.5;
      if (metres < 400_000) score += 1;
      else if (metres < 1_000_000) score += 0.5;
      if (!best || score > best.score) best = { from, to, score };
    });
  });
  return best;
};

// ---------------------------------------------------------------- routing

// <shared-core>
/** Decodes an encoded polyline with six decimal places, as OSRM sends it, into [lat, lon] pairs. */
const decodePolyline = (text) => {
  const str = String(text || "");
  const points = [];
  let index = 0;
  let lat = 0;
  let lon = 0;
  const next = () => {
    let result = 0;
    let shift = 0;
    let byte;
    do {
      if (index >= str.length) return null;
      byte = str.charCodeAt(index) - 63;
      index += 1;
      if (byte < 0 || byte > 63) return null;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && shift < 35);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < str.length) {
    const dLat = next();
    const dLon = next();
    if (dLat === null || dLon === null) break;
    lat += dLat;
    lon += dLon;
    points.push([lat / 1e6, lon / 1e6]);
  }
  return points;
};

const tileToLon = (x, z) => (x / 2 ** z) * 360 - 180;

const tileToLat = (y, z) => {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(Math.sinh(n));
};
// </shared-core>

const POLYLINE_RX = /^[\x3f-\x7e]*$/;
// OSRM snaps each end to the nearest road in its data. A place far from any road it knows (another
// continent, an island) snaps somewhere else entirely, so such answers count as "no route".
const SNAP_LIMIT_M = 10_000;

const _routeUrl = (mode, from, to) => {
  const base = settings.routerUrl.split("{profile}").join(mode);
  const coords = `${from.lon.toFixed(6)},${from.lat.toFixed(6)};${to.lon.toFixed(6)},${to.lat.toFixed(6)}`;
  // Steps say whether a route takes a ferry. Their own geometry is not needed.
  return `${base}/${coords}?overview=simplified&geometries=polyline6&steps=true&alternatives=false`;
};

const _modes = () => (settings.routerUrl.includes("{profile}") ? MODES : ["car"]);

/** { distance, duration, geometry } for a mode, null when there is no route, undefined on failure. */
const _fetchRoute = async (mode, from, to, fetcher, deadline) => {
  if (!_takeBudget("route")) return undefined;
  const body = await _fetchJson(_routeUrl(mode, from, to), fetcher, ROUTE_TIMEOUT_MS, deadline, false);
  if (!body) return undefined;
  if (body.code === "NoRoute" || body.code === "NoSegment") return null;
  const route = body.code === "Ok" && Array.isArray(body.routes) ? body.routes[0] : null;
  if (!route) return undefined;
  const distance = Number(route.distance);
  const duration = Number(route.duration);
  if (!Number.isFinite(distance) || !Number.isFinite(duration) || distance < 0 || duration < 0) return undefined;
  const straight = _haversine(from, to);
  const snapped = Array.isArray(body.waypoints) ? body.waypoints.map((w) => Number(w?.distance)) : [];
  if (snapped.some((m) => Number.isFinite(m) && (m > SNAP_LIMIT_M || (m > 1000 && m > straight / 2)))) return null;
  const geometry = typeof route.geometry === "string" && route.geometry.length <= MAX_GEOMETRY && POLYLINE_RX.test(route.geometry) ? route.geometry : "";
  // OSRM's car, bike and foot routes use ferries where they must, and label those steps.
  const legs = Array.isArray(route.legs) ? route.legs : [];
  const ferry = legs.some((leg) => Array.isArray(leg?.steps) && leg.steps.some((step) => step?.mode === "ferry"));
  return { distance, duration, geometry, ferry };
};

const _route = (mode, from, to, fetcher, deadline) => {
  const round = (n) => n.toFixed(4);
  const key = _hash(`route|v${CACHE_VERSION}|${settings.routerUrl}|${mode}|${round(from.lat)},${round(from.lon)}|${round(to.lat)},${round(to.lon)}`);
  return _cached(routeStore, key, ROUTE_CACHE_MS, () => _fetchRoute(mode, from, to, fetcher, deadline));
};

/** Whatever has settled by the deadline. Requests still running finish in the background and fill the cache. */
const _collect = (promises, deadline) =>
  new Promise((resolve) => {
    const values = new Array(promises.length).fill(undefined);
    let left = promises.length;
    let timer = null;
    const finish = () => {
      if (timer) clearTimeout(timer);
      resolve(values);
    };
    if (!left) return finish();
    timer = setTimeout(finish, Math.max(0, deadline - clock.now()));
    timer.unref?.();
    promises.forEach((promise, i) => {
      Promise.resolve(promise)
        .then(
          (value) => {
            values[i] = value;
          },
          () => {},
        )
        .finally(() => {
          left -= 1;
          if (left === 0) finish();
        });
    });
  });

// ---------------------------------------------------------------- flights

/** Encodes [lat, lon] pairs as a polyline with six decimal places, like OSRM's. */
const _encodePolyline = (points) => {
  let out = "";
  let lastLat = 0;
  let lastLon = 0;
  const encode = (value) => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lat, lon] of points) {
    const nextLat = Math.round(lat * 1e6);
    const nextLon = Math.round(lon * 1e6);
    encode(nextLat - lastLat);
    encode(nextLon - lastLon);
    lastLat = nextLat;
    lastLon = nextLon;
  }
  return out;
};

/**
 * Points along the great circle between two places. Longitudes run on past ±180 instead of jumping, so
 * a flight across the Pacific is drawn as one arc.
 */
const _greatCircle = (from, to, count = FLIGHT_ARC_POINTS) => {
  const rad = Math.PI / 180;
  const vec = ({ lat, lon }) => [Math.cos(lat * rad) * Math.cos(lon * rad), Math.cos(lat * rad) * Math.sin(lon * rad), Math.sin(lat * rad)];
  const a = vec(from);
  const b = vec(to);
  const angle = Math.acos(Math.min(1, Math.max(-1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
  const points = [];
  let previous = null;
  for (let i = 0; i <= count; i += 1) {
    const f = i / count;
    let p;
    if (angle < 1e-9) {
      p = a;
    } else {
      const wa = Math.sin((1 - f) * angle) / Math.sin(angle);
      const wb = Math.sin(f * angle) / Math.sin(angle);
      p = [wa * a[0] + wb * b[0], wa * a[1] + wb * b[1], wa * a[2] + wb * b[2]];
    }
    const lat = Math.atan2(p[2], Math.hypot(p[0], p[1])) / rad;
    let lon = Math.atan2(p[1], p[0]) / rad;
    if (previous !== null) {
      while (lon - previous > 180) lon -= 360;
      while (lon - previous < -180) lon += 360;
    }
    previous = lon;
    points.push([Math.round(lat * 1e6) / 1e6, Math.round(lon * 1e6) / 1e6]);
  }
  return points;
};

/** An estimated direct flight, shaped like a route: distance, duration and geometry. */
const _flight = (from, to) => {
  const distance = _haversine(from, to);
  return {
    distance,
    duration: (distance / 1000 / FLIGHT_SPEED_KMH) * 3600 + FLIGHT_EXTRA_S,
    geometry: _encodePolyline(_greatCircle(from, to)),
  };
};

// ---------------------------------------------------------------- map scope and tile tokens

const _lonToTileX = (lon, z) => ((lon + 180) / 360) * 2 ** z;

const _latToTileY = (lat, z) => {
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clamped * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z;
};

// The smallest map the panel shows (a phone), minus Leaflet's fitBounds padding.
const VIEW_WIDTH = 340 - 32;
const VIEW_HEIGHT = 200 - 32;

const _bbox = (points) => {
  const lats = points.map((p) => p[0]);
  const lons = points.map((p) => p[1]);
  return { south: Math.min(...lats), north: Math.max(...lats), west: Math.min(...lons), east: Math.max(...lons) };
};

const _fitZoom = (bbox) => {
  for (let z = 18; z > 0; z -= 1) {
    const w = (_lonToTileX(bbox.east, z) - _lonToTileX(bbox.west, z)) * 256;
    const h = (_latToTileY(bbox.south, z) - _latToTileY(bbox.north, z)) * 256;
    if (w <= VIEW_WIDTH && h <= VIEW_HEIGHT) return z;
  }
  return 0;
};

/**
 * The tiles a panel may load: a rectangle of tiles at the lowest zoom around the route, with room for
 * the viewport and Leaflet's buffer, and the same area at up to four zoom levels more.
 */
const _scope = (points) => {
  const bbox = _bbox(points);
  const zMin = Math.max(0, Math.min(15, _fitZoom(bbox) - 1));
  const zMax = Math.min(19, zMin + ZOOM_RANGE);
  const n = 2 ** zMin;
  let x0 = Math.floor(_lonToTileX(bbox.west, zMin)) - 4;
  // Longitudes past ±180 (a flight across the Pacific) give columns outside 0..n-1; _inScope wraps them.
  let x1 = Math.floor(_lonToTileX(bbox.east, zMin)) + 4;
  if (x1 - x0 + 1 >= n) {
    // The whole world: one world's width, centred on the route, so a route across ±180 stays in view.
    x0 = Math.round(_lonToTileX((bbox.west + bbox.east) / 2, zMin) - n / 2);
    x1 = x0 + n - 1;
  }
  const y0 = Math.max(0, Math.floor(_latToTileY(bbox.north, zMin)) - 3);
  const y1 = Math.min(n - 1, Math.floor(_latToTileY(bbox.south, zMin)) + 3);
  return { zMin, zMax, x0, x1, y0, y1 };
};

const _inScope = (scope, z, x, y) => {
  if (z < scope.zMin || z > scope.zMax) return false;
  const shift = 2 ** (z - scope.zMin);
  const xs = Math.floor(x / shift);
  const ys = Math.floor(y / shift);
  if (ys < scope.y0 || ys > scope.y1) return false;
  const n = 2 ** scope.zMin;
  const span = scope.x1 - scope.x0;
  if (span >= n - 1) return true;
  const rel = (((xs - scope.x0) % n) + n) % n;
  return rel <= span;
};

const _tokenMac = (payload) => createHmac("sha256", SECRET).update(`navtile:${payload}`).digest("base64url").slice(0, 32);

/** A token for the tile route. It expires on the hour, so both renders of a search share one tile URL. */
const _issueToken = (scope, now) => {
  const expires = (Math.floor(now / HOUR_MS) + 1) * HOUR_MS + TOKEN_TTL_MS;
  const payload = [expires.toString(36), scope.zMin, scope.zMax, scope.x0, scope.x1, scope.y0, scope.y1].join(".");
  return `${payload}.${_tokenMac(payload)}`;
};

const TOKEN_RX = /^([0-9a-z]{1,12})\.(\d{1,2})\.(\d{1,2})\.(-?\d{1,7})\.(-?\d{1,7})\.(\d{1,7})\.(\d{1,7})\.([\w-]{32})$/;

/** The scope of a valid, unexpired token, or null. */
const _checkToken = (token, now = clock.now()) => {
  const match = TOKEN_RX.exec(String(token ?? ""));
  if (!match) return null;
  const payload = match.slice(1, 8).join(".");
  const expected = Buffer.from(_tokenMac(payload));
  const given = Buffer.from(match[8]);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (parseInt(match[1], 36) < now) return null;
  const [zMin, zMax, x0, x1, y0, y1] = match.slice(2, 8).map(Number);
  if (zMin > zMax || x0 > x1 || y0 > y1) return null;
  return { zMin, zMax, x0, x1, y0, y1 };
};

// ---------------------------------------------------------------- formatting

const _unitsFor = (locale, parsed) => {
  if (parsed.units) return parsed.units;
  if (settings.units !== "auto") return settings.units;
  try {
    const region = new Intl.Locale(locale).maximize().region;
    return IMPERIAL_REGIONS.has(region) ? "imperial" : "metric";
  } catch {
    return "metric";
  }
};

const _unit = (locale, unit, value, digits = 0) =>
  new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "short", maximumFractionDigits: digits }).format(value);

const _formatDistance = (metres, units, locale) => {
  if (units === "imperial") {
    const miles = metres / 1609.344;
    if (miles < 0.1) return _unit(locale, "foot", Math.round(metres / 0.3048 / 10) * 10);
    return _unit(locale, "mile", miles < 10 ? Math.round(miles * 10) / 10 : Math.round(miles), 1);
  }
  if (metres < 1000) return _unit(locale, "meter", Math.round(metres / 10) * 10);
  const km = metres / 1000;
  return _unit(locale, "kilometer", km < 10 ? Math.round(km * 10) / 10 : Math.round(km), 1);
};

const _formatDuration = (seconds, locale) => {
  const minutes = Math.max(1, Math.round(seconds / 60));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return [_unit(locale, "day", days), hours ? _unit(locale, "hour", hours) : ""].filter(Boolean).join(" ");
  if (hours) return [_unit(locale, "hour", hours), rest ? _unit(locale, "minute", rest) : ""].filter(Boolean).join(" ");
  return _unit(locale, "minute", rest);
};

// ---------------------------------------------------------------- rendering

// degoog's ctx.apiBase leaves out the DEGOOG_BASE_URL path (v1.1.1), so add it here.
const _basePath = () => {
  const raw = String(globalThis.process?.env?.DEGOOG_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  if (!/^https?:\/\//i.test(raw)) return raw;
  try {
    const path = new URL(raw).pathname.replace(/\/+$/, "");
    return path === "/" ? "" : path;
  } catch {
    return "";
  }
};

const _pluginUrl = (route) => {
  if (!apiBase) return "";
  const base = _basePath();
  const prefix = base && !apiBase.startsWith(`${base}/`) ? `${base}${apiBase}` : apiBase;
  return `${prefix}${route}`;
};

const _attrs = (obj) =>
  Object.entries(obj)
    .filter(([, value]) => value !== undefined && value !== null && value !== false)
    .map(([name, value]) => ` data-nav-${name}="${_esc(value)}"`)
    .join("");

/** A place's name and the parts that place it ("Pennsylvania, United States"), without repeats. */
const _labelParts = (place) => {
  if (place.here) return [place.name];
  const parts = place.address || place.postcode ? [place.name, place.city, place.state] : [place.name, place.state, place.country];
  const seen = new Set();
  return parts.filter(Boolean).filter((part) => {
    const key = _fold(part);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * A place for the card's heading, as HTML: the name, then the region in a span that phones hide, so
 * they show "New York → Philadelphia" and wider screens the full "…, Pennsylvania, United States".
 */
const _labelHtml = (place) => {
  const [name, ...rest] = _labelParts(place);
  const detail = rest.length ? `<span class="nav-place-detail">, ${_esc(rest.join(", "))}</span>` : "";
  return `${_esc(name)}${detail}`;
};

const _osmUrl = (from, to, mode) =>
  `https://www.openstreetmap.org/directions?${new URLSearchParams({
    engine: OSM_ENGINES[mode] ?? OSM_ENGINES.car,
    route: `${from.lat.toFixed(5)},${from.lon.toFixed(5)};${to.lat.toFixed(5)},${to.lon.toFixed(5)}`,
  })}`;

const _modeFigures = (result, units, locale, tr) => {
  if (!result) return { duration: tr("labels.unavailable"), distance: "" };
  return { duration: _formatDuration(result.duration, locale), distance: _formatDistance(result.distance, units, locale) };
};

const _modesHtml = (modes, results, selected, interactive, units, locale, tr) => {
  const items = modes.map((mode) => {
    const figures = _modeFigures(results[mode], units, locale, tr);
    const icon = `<i class="fas ${MODE_ICONS[mode]} nav-mode-icon" aria-hidden="true"></i>`;
    const ferry = results[mode]?.ferry
      ? `<span class="nav-mode-ferry" data-nav-ferry title="${_esc(tr("labels.ferry"))}"><i class="fas fa-ship" aria-hidden="true"></i><span class="nav-sr">${_esc(tr("labels.ferry"))}</span></span>`
      : "";
    const name = `<span class="nav-mode-name">${_esc(tr(`modes.${mode}`))}${ferry}</span>`;
    const time = `<span class="nav-mode-time" data-nav-field="duration">${_esc(figures.duration)}</span>`;
    const dist = figures.distance ? `<span class="nav-mode-dist" data-nav-field="distance">${_esc(figures.distance)}</span>` : "";
    // A flight is an estimate, not a timetable; say so where the figure is.
    const hint = mode === "plane" ? ` title="${_esc(tr("labels.flightEstimate"))}"` : "";
    if (interactive) {
      const pressed = mode === selected ? "true" : "false";
      const disabled = results[mode] ? "" : " disabled";
      return `<button type="button" class="nav-mode" data-nav-mode-btn="${mode}" aria-pressed="${pressed}"${disabled}${hint}>${icon}<span class="nav-mode-text">${name}${time}${dist}</span></button>`;
    }
    return `<div class="nav-mode" data-nav-mode-row="${mode}"${hint}><dt class="nav-mode-label">${icon}${name}</dt><dd class="nav-mode-text">${time}${dist}</dd></div>`;
  });
  if (interactive) {
    return `<div class="nav-modes" role="group" aria-label="${_esc(tr("labels.modes"))}" data-nav-modes>${items.join("")}</div>`;
  }
  return `<dl class="nav-modes nav-modes-static" data-nav-modes>${items.join("")}</dl>`;
};

const _routing = () =>
  _hostOf(settings.routerUrl) === "routing.openstreetmap.de"
    ? { name: "FOSSGIS OSRM", site: "https://routing.openstreetmap.de/about.html" }
    : { name: "OSRM", site: "https://project-osrm.org/" };

const _link = (href, text) => `<a href="${_esc(href)}" target="_blank" rel="noopener noreferrer">${_esc(text)}</a>`;

/** A translated label whose {name} is a link. The marker survives translation and escaping untouched. */
const _labelLink = (tr, key, { name, site }) => {
  const marker = "\u0000name\u0000";
  const [before, after = ""] = String(tr(key, { name: marker })).split(marker);
  return `${_esc(before)}${_link(site, name)}${_esc(after)}`;
};

const PLACE_SOURCES = {
  ...GEOCODERS,
  builtin: { name: "GeoNames", site: "https://www.geonames.org/" },
  airports: { name: "OurAirports", site: "https://ourairports.com/" },
};

/** The credit line. Places are credited to each source that found one: GeoNames, Photon or Nominatim. */
const _credit = (tr, sources = [settings.geocoder]) => {
  const places = [...new Set(sources.filter((source) => PLACE_SOURCES[source]))];
  if (!places.length) places.push(settings.geocoder);
  const marker = "\u0000sources\u0000";
  const [before, after = ""] = String(tr("labels.geocodingBy", { name: marker })).split(marker);
  const links = places.map((source) => _link(PLACE_SOURCES[source].site, PLACE_SOURCES[source].name)).join(", ");
  return [
    _link("https://www.openstreetmap.org/copyright", settings.tileAttribution),
    _link("https://www.openstreetmap.org/fixthemap", tr("labels.fixMap")),
    _labelLink(tr, "labels.routingBy", _routing()),
    `${_esc(before)}${links}${_esc(after)}`,
  ].join(' <span aria-hidden="true">·</span> ');
};

const _renderCard = ({ pair, parsed, results, locale, nojs, now, tr }) => {
  const { from, to } = pair;
  const ground = _modes();
  const units = _unitsFor(locale, parsed);
  const groundRouted = ground.filter((mode) => results[mode]);
  const noRoute = ground.every((mode) => results[mode] === null) || (results.car === null && !groundRouted.length);
  const straightMetres = _haversine(from, to);
  const straight = _formatDistance(straightMetres, units, locale);
  // Every trip long enough to fly gets an estimated direct flight next to the road routes; without a
  // road route it is the only option.
  const canFly = straightMetres >= FLIGHT_MIN_M;
  if (canFly) results = { ...results, plane: _flight(from, to) };
  const flight = canFly && noRoute && !groundRouted.length;
  const modes = flight ? ["plane"] : canFly ? [...ground, "plane"] : ground;
  const routed = modes.filter((mode) => results[mode]);
  // A trip to or from an airport opens on the flight.
  const flyFirst = (parsed.from.airport || parsed.to.airport) && routed.includes("plane");
  const selected = routed.includes(parsed.mode) ? parsed.mode : flyFirst ? "plane" : groundRouted[0] ?? routed[0] ?? modes[0];
  const showMap = settings.showMap && !nojs && Boolean(apiBase) && routed.length > 0;

  let note = "";
  if (flight) {
    note = `<p class="nav-note" data-nav-note>${_esc(tr("labels.flightNote"))}</p>`;
  } else if (!groundRouted.length) {
    note = `<p class="nav-note" data-nav-note>${_esc(tr(noRoute ? "labels.noRoute" : "labels.unavailableNow", { distance: straight }))}</p>`;
  }

  let rootAttrs = _attrs({ mode: selected, from: from.name, to: to.name });
  let map = "";
  if (showMap) {
    // A flight's arc carries both ends, with longitudes unwrapped past ±180; the raw destination would
    // sit on the far side of the date line from it.
    const points = flight ? [] : [[from.lat, from.lon], [to.lat, to.lon]];
    const geoms = {};
    for (const mode of routed) {
      geoms[mode] = results[mode].geometry;
      points.push(...decodePolyline(results[mode].geometry));
    }
    const scope = _scope(points);
    const token = _issueToken(scope, now);
    const toLon = flight ? points.at(-1)[1] : to.lon;
    rootAttrs += _attrs({
      "from-ll": `${from.lat.toFixed(6)},${from.lon.toFixed(6)}`,
      "to-ll": `${to.lat.toFixed(6)},${toLon.toFixed(6)}`,
      ...Object.fromEntries(routed.map((mode) => [`geom-${mode}`, geoms[mode]])),
      tiles: _pluginUrl(`/tile?z={z}&x={x}&y={y}&k=${token}`),
      scope: [scope.zMin, scope.zMax, scope.x0, scope.x1, scope.y0, scope.y1].join(","),
      "leaflet-js": _pluginUrl(`/leaflet.js?v=${LEAFLET_VERSION}`),
      "leaflet-css": _pluginUrl(`/leaflet.css?v=${LEAFLET_VERSION}`),
    });
    map =
      `<div class="nav-map" data-nav-map data-nav-failed="${_esc(tr("labels.mapUnavailable"))}" role="region" aria-label="${_esc(tr("labels.map"))}">` +
      `<span class="nav-map-status" data-nav-map-status>${_esc(tr("labels.loadingMap"))}</span></div>`;
  }

  const html = _render({
    attrs: rootAttrs,
    fromName: _labelHtml(from),
    toName: _labelHtml(to),
    modes: routed.length ? _modesHtml(modes, results, selected, showMap, units, locale, tr) : "",
    note,
    map,
    open: `<a class="nav-open" href="${_esc(_osmUrl(from, to, selected))}" target="_blank" rel="noopener noreferrer" data-nav-open>${_esc(tr("labels.openOsm"))}<i class="fas fa-external-link-alt nav-open-icon" aria-hidden="true"></i><span class="nav-sr">${_esc(tr("labels.newTab"))}</span></a>`,
    credit: _credit(tr, [from.source, to.source].filter(Boolean)),
  });
  // No heading: "Directions" would promise turn-by-turn guidance the panel does not give.
  return { title: "", html };
};

// ---------------------------------------------------------------- tile route

const tileCache = new Map();
const tileInflight = new Map();
let tileCacheBytes = 0;
const tileSlots = { active: 0, queue: [] };

const _acquireTile = () => {
  if (tileSlots.active < TILE_CONCURRENCY) {
    tileSlots.active += 1;
    return Promise.resolve(true);
  }
  if (tileSlots.queue.length >= TILE_QUEUE) return Promise.resolve(false);
  return new Promise((resolve) => tileSlots.queue.push(resolve));
};

const _releaseTile = () => {
  const next = tileSlots.queue.shift();
  if (next) next(true);
  else tileSlots.active -= 1;
};

const _dropTile = (key) => {
  const entry = tileCache.get(key);
  if (!entry) return;
  tileCache.delete(key);
  tileCacheBytes -= entry.bytes.length;
};

const _cacheTile = (key, entry) => {
  _dropTile(key);
  while (tileCache.size && tileCacheBytes + entry.bytes.length > TILE_CACHE_BYTES) _dropTile(tileCache.keys().next().value);
  tileCache.set(key, entry);
  tileCacheBytes += entry.bytes.length;
};

/** The body, or null once it passes max bytes. */
const _readCapped = async (response, max) => {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.length <= max ? bytes : null;
  }
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};

const _sniffImage = (bytes) => {
  if (!bytes || bytes.length < 12) return null;
  const ascii = (start, text) => [...text].every((ch, i) => bytes[start + i] === ch.charCodeAt(0));
  if (bytes[0] === 0x89 && ascii(1, "PNG")) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return null;
};

const _isPublicHost = (host) => {
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".lan")) return false;
  if (host.endsWith(".internal") || host.endsWith(".home.arpa") || !host.includes(".")) return false;
  if (/^\[|^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  return true;
};

/** The instance's own origin for the tile server's Referer, only when it is a public https address. */
const _referer = () => {
  const raw = String(globalThis.process?.env?.DEGOOG_BASE_URL ?? "").trim();
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && _isPublicHost(url.hostname.toLowerCase()) ? `${url.origin}/` : "";
  } catch {
    return "";
  }
};

const _tileUpstream = (z, x, y) =>
  settings.tileUrl
    .split("{z}")
    .join(String(z))
    .split("{x}")
    .join(String(x))
    .split("{y}")
    .join(String(y))
    .split("{s}")
    .join("a")
    .split("{r}")
    .join("");

const _maxAge = (response) => {
  const match = /max-age=(\d{1,10})/i.exec(String(response.headers?.get?.("cache-control") ?? ""));
  const ms = match ? Number(match[1]) * 1000 : 0;
  return Math.min(TILE_MAX_CACHE_MS, Math.max(TILE_MIN_CACHE_MS, ms));
};

const _downloadTile = (url) =>
  _withTimeout(TILE_TIMEOUT_MS, async (signal) => {
    const headers = { Accept: "image/png,image/webp,image/jpeg;q=0.9,image/*;q=0.5", "User-Agent": USER_AGENT };
    const referer = _referer();
    if (referer) headers.Referer = referer;
    const response = await pluginFetch(url, { signal, headers });
    if (!response || !response.ok) return null;
    if (!String(response.headers?.get?.("content-type") ?? "").toLowerCase().startsWith("image/")) return null;
    if (Number(response.headers?.get?.("content-length") || 0) > TILE_MAX_BYTES) return null;
    const bytes = await _readCapped(response, TILE_MAX_BYTES);
    const type = _sniffImage(bytes);
    return type ? { bytes, type, expires: clock.now() + _maxAge(response) } : null;
  }).catch(() => null);

/** A tile, "busy" when the plugin is at its limits, or null when the tile server failed. */
const _fetchTile = async (z, x, y) => {
  const url = _tileUpstream(z, x, y);
  const cached = tileCache.get(url);
  if (cached && cached.expires > clock.now()) {
    _cacheTile(url, cached);
    return cached;
  }
  _dropTile(url);
  if (tileInflight.has(url)) return tileInflight.get(url);
  if (!_takeBudget("tile")) return "busy";
  const pending = (async () => {
    if (!(await _acquireTile())) return "busy";
    try {
      const tile = await _downloadTile(url);
      if (tile) _cacheTile(url, tile);
      return tile;
    } finally {
      _releaseTile();
    }
  })().finally(() => tileInflight.delete(url));
  tileInflight.set(url, pending);
  return pending;
};

const _plain = (status, text) =>
  new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

const _assets = new Map();

const _assetRoute = (path, file, type) => ({
  method: "get",
  path,
  rateLimit: true,
  async handler() {
    let source = _assets.get(file);
    if (!source) {
      if (typeof readFile !== "function") return _plain(503, "Unavailable");
      source = await Promise.resolve()
        .then(() => readFile(file))
        .catch(() => null);
      if (typeof source !== "string" || !source) return _plain(503, "Unavailable");
      _assets.set(file, source);
    }
    return new Response(source, {
      status: 200,
      headers: {
        "Content-Type": type,
        "Cache-Control": "public, max-age=604800, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
});

const INT_RX = /^\d{1,7}$/;

/** The finished card for a search, or empty. Never rejects. */
const _build = async (query, { locale, fetcher, nojs, now, origin }) => {
  const empty = { title: "", html: "" };
  try {
    const parsed = _parseQuery(query);
    if (!parsed) return empty;
    const deadline = clock.now() + executeBudget;
    const tr = (key, vars) => _t(key, vars, locale);
    const bare = !parsed.explicit;
    if (parsed.here && !origin) {
      // Ask for the visitor's position only once the destination is known to be a town, city or address,
      // so "walk to school" never prompts. The destination is looked up like a bare search.
      const tos = await _resolveSide(parsed.to, true, locale, fetcher, deadline);
      return tos?.length ? _locateCard(query, locale, tos[0]) : empty;
    }
    const here = parsed.here ? [{ here: true, name: tr("labels.yourLocation"), lat: origin.lat, lon: origin.lon, state: "", country: "", cc: "" }] : null;
    let [froms, tos] = await Promise.all([
      here ?? _resolveSide(parsed.from, bare, locale, fetcher, deadline),
      _resolveSide(parsed.to, bare || Boolean(here), locale, fetcher, deadline),
    ]);
    if (parsed.from.address && parsed.to.address) {
      [froms, tos] = await _shareLocality(parsed, froms, tos, locale, fetcher, deadline);
    }
    if (!froms?.length || !tos?.length) return empty;
    const pair = _pickPair(froms, tos);
    if (!pair) return empty;
    const modes = _modes();
    const order = parsed.mode && modes.includes(parsed.mode) ? [parsed.mode, ...modes.filter((m) => m !== parsed.mode)] : modes;
    const values = await _collect(
      order.map((mode) => _route(mode, pair.from, pair.to, fetcher, deadline)),
      deadline,
    );
    const results = Object.fromEntries(order.map((mode, i) => [mode, values[i]]));
    return _renderCard({ pair, parsed, results, locale, nojs, now, tr });
  } catch {
    return empty;
  }
};

// Cards being built, by locale and search, so the skeleton's /panel request waits on the same work.
// Entries leave once the card is done; a later request builds it again from the caches.
const pendingPanels = new Map();

const _panelJob = (query, locale, fetcher, now, origin = null) => {
  const key = `${locale}|${query}|${origin ? `${origin.lat},${origin.lon}` : ""}`;
  const pending = pendingPanels.get(key);
  if (pending && pending.expires > clock.now()) return pending.promise;
  const promise = _build(query, { locale, fetcher, nojs: false, now, origin });
  const entry = { promise, expires: clock.now() + PENDING_MS };
  _remember(pendingPanels, key, entry, PENDING_LIMIT);
  promise.finally(() => {
    if (pendingPanels.get(key) === entry) pendingPanels.delete(key);
  });
  return promise;
};

/** "lat,lon" from the browser, rounded to about 100 m, or null. */
const _origin = (text) => {
  const match = /^(-?\d{1,2}(?:\.\d{1,8})?),(-?\d{1,3}(?:\.\d{1,8})?)$/.exec(String(text ?? "").trim());
  if (!match) return null;
  const lat = Math.round(Number(match[1]) * 1000) / 1000;
  const lon = Math.round(Number(match[2]) * 1000) / 1000;
  return _validPoint(lat, lon) ? { lat, lon } : null;
};

/**
 * A card for "distance to chicago": script.js asks the browser for the visitor's position and loads the
 * finished card for it, or explains how to allow location access and offers to try again.
 */
const _locateCard = (query, locale, to) => {
  const tr = (key, vars) => _t(key, vars, locale);
  const src = _pluginUrl(`/panel?${new URLSearchParams({ q: query, l: locale })}`);
  const messages = ["finding", "denied", "unavailable", "insecure", "failed"]
    .map((key) => ` data-nav-msg-${key}="${_esc(tr(`locate.${key}`))}"`)
    .join("");
  const bar = (kind) => `<span class="nav-skel nav-skel-${kind}"></span>`;
  const html =
    `<div class="nav-card nav-locate" data-nav-card data-nav-locate="${_esc(src)}" data-nav-locate-state="finding"${messages}>` +
    `<div class="nav-head"><div class="nav-route"><span class="nav-place" data-nav-place="from">${_esc(tr("labels.yourLocation"))}</span>` +
    `<span class="nav-arrow" aria-hidden="true">→</span><span class="nav-place" data-nav-place="to">${_labelHtml(to)}</span></div>` +
    `</div>` +
    `<p class="nav-note" data-nav-locate-status role="status">${_esc(tr("locate.finding"))}</p>` +
    `<button type="button" class="nav-retry" data-nav-locate-retry hidden>${_esc(tr("locate.retry"))}</button>` +
    `<div class="nav-modes" aria-hidden="true">${bar("mode").repeat(4)}</div>` +
    `<div class="nav-skel nav-skel-map" aria-hidden="true"></div>` +
    `</div>`;
  return { title: "", html };
};

/** A placeholder card with the shape of the real one, which script.js replaces. */
const _skeleton = (query, locale) => {
  const tr = (key, vars) => _t(key, vars, locale);
  const src = _pluginUrl(`/panel?${new URLSearchParams({ q: query, l: locale })}`);
  const bar = (kind) => `<span class="nav-skel nav-skel-${kind}"></span>`;
  const html =
    `<div class="nav-card nav-skeleton" data-nav-card data-nav-src="${_esc(src)}" aria-busy="true">` +
    `<span class="nav-sr">${_esc(tr("labels.loading"))}</span>` +
    `<div class="nav-head" aria-hidden="true">${bar("title")}${bar("line")}</div>` +
    `<div class="nav-modes" aria-hidden="true">${bar("mode").repeat(4)}</div>` +
    `<div class="nav-skel nav-skel-map" aria-hidden="true"></div>` +
    `</div>`;
  // No heading: "Directions" would promise turn-by-turn guidance the panel does not give.
  return { title: "", html };
};

export const routes = [
  _assetRoute("/leaflet.js", "vendor/leaflet/leaflet.js", "text/javascript; charset=utf-8"),
  _assetRoute("/leaflet.css", "vendor/leaflet/leaflet.css", "text/css; charset=utf-8"),
  {
    // The finished card for a skeleton the slot painted. It answers only searches the slot itself would
    // show a panel for, waits on the work the slot started, and has the same budgets behind it.
    method: "get",
    path: "/panel",
    rateLimit: true,
    async handler(request) {
      const params = new URL(request.url).searchParams;
      const query = String(params.get("q") ?? "");
      const none = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      if (!_parseQuery(query)) return none();
      if (typeof pluginFetch !== "function") return _plain(503, "Unavailable");
      const locale = _safeLocale(params.get("l"));
      const parsed = _parseQuery(query);
      const origin = parsed.here ? _origin(params.get("from")) : null;
      // Without a position the route answers the card that asks for one; a bad position gets nothing.
      if (parsed.here && params.has("from") && !origin) return none();
      const panel = await _panelJob(query, locale, pluginFetch, clock.now(), origin);
      if (!panel?.html) return none();
      return new Response(panel.html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        },
      });
    },
  },
  {
    // A map loads a few dozen tiles at once, more than degoog's per-visitor rate limit allows, so this
    // route limits itself: tokens scoped to the panel's area, a per-minute budget and a download queue.
    method: "get",
    path: "/tile",
    rateLimit: false,
    async handler(request) {
      const params = new URL(request.url).searchParams;
      const [zText, xText, yText] = ["z", "x", "y"].map((name) => String(params.get(name) ?? ""));
      if (![zText, xText, yText].every((value) => INT_RX.test(value))) return _plain(400, "Bad request");
      const [z, x, y] = [zText, xText, yText].map(Number);
      if (z > 19 || x >= 2 ** z || y >= 2 ** z) return _plain(400, "Bad request");
      const scope = _checkToken(params.get("k"));
      if (!scope || !_inScope(scope, z, x, y)) return _plain(403, "Forbidden");
      if (typeof pluginFetch !== "function") return _plain(503, "Unavailable");
      const tile = await _fetchTile(z, x, y);
      if (tile === "busy") return new Response("Busy", { status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store" } });
      if (!tile) return _plain(502, "Tile unavailable");
      return new Response(tile.bytes, {
        status: 200,
        headers: {
          "Content-Type": tile.type,
          "Content-Length": String(tile.bytes.length),
          "Cache-Control": "public, max-age=604800",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
        },
      });
    },
  },
];

// ---------------------------------------------------------------- slot

export const slot = {
  id: "navigation",
  name: "Navigation",
  description:
    "Shows a map with driving, cycling, walking and estimated flight times and distances between two places, for searches such as “new york to philadelphia” or “directions from san francisco to los angeles”. Uses OpenStreetMap data.",
  isClientExposed: false,
  supportsNojs: true,
  position: "at-a-glance",
  slotPositions: ["at-a-glance", "above-results", "full-width-above-results", "below-results"],

  settingsSchema: [
    {
      key: "geocoder",
      label: "Geocoder",
      type: "select",
      options: ["photon", "nominatim"],
      optionLabels: ["Photon", "Nominatim"],
      default: "photon",
      description:
        "Service that finds the places, both built on OpenStreetMap data. Only the place names are sent. The public Nominatim server allows one request per second for all your visitors.",
    },
    {
      key: "geocoderUrl",
      label: "Geocoder address",
      type: "url",
      default: "",
      placeholder: "https://photon.komoot.io",
      description: "Leave empty to use the public server of the geocoder above, or enter the address of your own Photon or Nominatim server.",
    },
    {
      key: "routerUrl",
      label: "Routing address",
      type: "url",
      default: DEFAULT_ROUTER,
      placeholder: DEFAULT_ROUTER,
      description:
        "OSRM route service. {profile} becomes car, bike or foot. Without {profile}, only driving times are shown. The default is the FOSSGIS server used by openstreetmap.org.",
    },
    {
      key: "tileUrl",
      label: "Map tiles address",
      type: "url",
      default: DEFAULT_TILES,
      placeholder: DEFAULT_TILES,
      description: "Map tile server, with {z}, {x} and {y}. Your degoog server downloads and caches the tiles, so visitors never contact it.",
    },
    {
      key: "tileAttribution",
      label: "Map credit",
      type: "text",
      default: DEFAULT_ATTRIBUTION,
      description: "Credit shown under the map. Keep the OpenStreetMap credit, which its licence requires.",
    },
    {
      key: "units",
      label: "Units",
      type: "select",
      options: ["auto", "metric", "imperial"],
      optionLabels: ["Automatic", "Kilometres", "Miles"],
      default: "auto",
      description: "Automatic uses miles for visitors whose language names a country that uses miles, such as the United States.",
    },
    {
      key: "bareTriggers",
      label: "Match place pairs on their own",
      type: "toggle",
      default: "true",
      description: "Show a panel for searches such as “new york to philadelphia”. Turn off to need a word such as directions, distance or how far.",
    },
    {
      key: "showMap",
      label: "Show map",
      type: "toggle",
      default: "true",
      description: "Show an interactive map of the route. Turn off to show only times and distances.",
    },
  ],

  async init(ctx) {
    template = ctx?.template || "";
    pluginFetch = typeof ctx?.fetch === "function" ? ctx.fetch : null;
    readFile = typeof ctx?.readFile === "function" ? ctx.readFile : null;
    apiBase = typeof ctx?.apiBase === "string" ? ctx.apiBase.replace(/\/+$/, "") : "";
    geocodeStore = _makeStore(_useCache(ctx, "ext:navigation:geocode", GEOCODE_CACHE_MS));
    routeStore = _makeStore(_useCache(ctx, "ext:navigation:route", ROUTE_CACHE_MS));
    // degoog awaits init, so the city and airport lists are ready before the first search. Without the
    // cities every place goes to the geocoder; without the airports no code is read as one.
    cities = null;
    airports = new Map();
    lastQuery = null;
    lastParse = null;
    if (readFile) {
      try {
        cities = _parseCities(await readFile(CITY_FILE));
      } catch {
        cities = null;
      }
      try {
        airports = _parseAirports(await readFile(AIRPORT_FILE));
      } catch {
        airports = new Map();
      }
      lastQuery = null;
      lastParse = null;
    }
  },

  configure(next) {
    const geocoder = String(next?.geocoder ?? "").trim().toLowerCase();
    settings.geocoder = ["photon", "nominatim"].includes(geocoder) ? geocoder : "photon";
    settings.geocoderUrl = _serviceUrl(next?.geocoderUrl, GEOCODERS[settings.geocoder].url);
    settings.routerUrl = _serviceUrl(next?.routerUrl, DEFAULT_ROUTER);
    settings.tileUrl = _serviceUrl(next?.tileUrl, DEFAULT_TILES, ["z", "x", "y"]);
    const credit = String(next?.tileAttribution ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    settings.tileAttribution = credit || DEFAULT_ATTRIBUTION;
    const units = String(next?.units ?? "").trim().toLowerCase();
    settings.units = ["auto", "metric", "imperial"].includes(units) ? units : "auto";
    settings.bareTriggers = _flag(next?.bareTriggers, true);
    settings.showMap = _flag(next?.showMap, true);
    lastQuery = null;
    lastParse = null;
    pendingPanels.clear();
  },

  trigger(query) {
    return _parseQuery(query) !== null;
  },

  async execute(query, context) {
    const empty = { title: "", html: "" };
    try {
      const parsed = _parseQuery(query);
      if (!parsed) return empty;
      const fetcher = typeof context?.fetch === "function" ? context.fetch : pluginFetch;
      if (typeof fetcher !== "function") return empty;
      const locale = _safeLocale(context?.locale);
      const now = Number.isFinite(context?.now) ? context.now : clock.now();
      const nojs = context?.nojs === true;
      // "Distance to chicago" needs the visitor's position, which only the browser can give.
      if (parsed.here && (nojs || !apiBase)) return empty;
      // No-JS pages, and instances without plugin routes, can only show the finished card.
      if (nojs || !apiBase) return await _build(query, { locale, fetcher, nojs, now });
      // Everything else paints at once: the finished card when it is ready within a moment (cached
      // answers), otherwise a skeleton that script.js swaps for the card from the /panel route.
      const job = _panelJob(query, locale, fetcher, now);
      const [ready] = peekMs > 0 ? await _collect([job], clock.now() + peekMs) : [undefined];
      if (ready !== undefined) return ready;
      return _skeleton(query, locale);
    } catch {
      return empty;
    }
  },
};

export const _internals = {
  parse: _parseQueryUncached,
  normalize: _normalize,
  fold: _fold,
  readings: _readings,
  pickPair: _pickPair,
  photonCandidates: _photonCandidates,
  nominatimCandidates: _nominatimCandidates,
  decodePolyline,
  tileToLat,
  tileToLon,
  scope: _scope,
  cityCount: () => cities?.rows.length ?? 0,
  airportCount: () => airports.size,
  photonHealth,
  isAddress: _isAddress,
  origin: _origin,
  inScope: _inScope,
  issueToken: _issueToken,
  checkToken: _checkToken,
  gate: _gate,
  formatDuration: _formatDuration,
  greatCircle: _greatCircle,
  encodePolyline: _encodePolyline,
  flight: _flight,
  formatDistance: _formatDistance,
  haversine: _haversine,
  settings: () => settings,
  userAgent: USER_AGENT,
  budgets,
  limits: {
    budgets: { geocode: GEOCODE_BUDGET_PER_MINUTE, route: ROUTE_BUDGET_PER_MINUTE, tile: TILE_BUDGET_PER_MINUTE },
    gateQueue: GATE_QUEUE,
    tileQueue: TILE_QUEUE,
    tileConcurrency: TILE_CONCURRENCY,
    maxGeometry: MAX_GEOMETRY,
    executeBudget: EXECUTE_BUDGET_MS,
  },
  setPeek: (ms) => {
    peekMs = Number.isFinite(ms) ? ms : PEEK_MS;
  },
  setBudget: (ms) => {
    executeBudget = Number.isFinite(ms) ? ms : EXECUTE_BUDGET_MS;
  },
  setClock: (next) => {
    clock = { ...clock, ...next };
  },
  resetClock: () => {
    clock = {
      now: () => Date.now(),
      sleep: (ms) =>
        new Promise((resolve) => {
          const timer = setTimeout(resolve, ms);
          timer.unref?.();
        }),
    };
  },
  clearCaches: () => {
    photonHealth.failures = 0;
    photonHealth.since = 0;
    photonHealth.downUntil = 0;
    geocodeStore.clear();
    routeStore.clear();
    inflight.clear();
    gates.clear();
    tileCache.clear();
    tileInflight.clear();
    tileCacheBytes = 0;
    tileSlots.active = 0;
    tileSlots.queue.length = 0;
    _assets.clear();
    pendingPanels.clear();
    for (const budget of Object.values(budgets)) {
      budget.start = 0;
      budget.used = 0;
    }
    lastQuery = null;
    lastParse = null;
  },
};

// The slot and route registries read the named `slot` and `routes` exports.
export default { slot, routes };
