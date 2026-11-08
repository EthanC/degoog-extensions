import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const pluginDir = path.resolve("plugins/navigation");
const fixtureDir = path.resolve("tests/fixtures/navigation");
const manifest = JSON.parse(await readFile("package.json", "utf8"));
const template = await readFile(path.join(pluginDir, "template.html"), "utf8");
const indexSource = await readFile(path.join(pluginDir, "index.js"), "utf8");
const scriptSource = await readFile(path.join(pluginDir, "script.js"), "utf8");
const readme = await readFile(path.join(pluginDir, "README.md"), "utf8");
const locales = Object.fromEntries(
  await Promise.all(
    ["en", "de", "fr", "it"].map(async (lang) => [
      lang,
      JSON.parse(await readFile(path.join(pluginDir, "locales", `${lang}.json`), "utf8")),
    ]),
  ),
);
const fixtures = Object.assign(
  {},
  ...(await Promise.all(
    ["photon", "osrm", "nominatim"].map(async (name) => JSON.parse(await readFile(path.join(fixtureDir, `${name}.json`), "utf8"))),
  )),
);

// Routes were recorded before the plugin asked OSRM for steps; the answers are the same otherwise.
for (const [url, entry] of Object.entries(fixtures)) {
  if (url.includes("steps=false")) fixtures[url.replace("steps=false", "steps=true")] = entry;
}

const lookup = (bank, key) =>
  key.split(".").reduce((cur, part) => (cur && typeof cur === "object" ? cur[part] : undefined), bank);

const translator = (key, vars, locale) => {
  const lang = String(locale || "en").split("-")[0];
  const value = lookup(locales[lang], key) ?? lookup(locales.en, key);
  if (typeof value !== "string") return key;
  if (!vars) return value;
  return value.replace(/\{([^}]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
};

const API_BASE = "/api/plugin/someone-degoog-extensions-navigation";
const { slot, routes, _internals, default: defaultExport } = await import(pathToFileURL(path.join(pluginDir, "index.js")).href);
slot.t = translator;

// The upstream services. Tests swap `upstream` to change what they answer.
const json = (entry) =>
  new Response(JSON.stringify(entry.body), { status: entry.status, headers: { "content-type": "application/json" } });

const service = ({ fail = false, answer } = {}) => {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {}, at: clockNow });
    if (fail) throw new Error("offline");
    if (answer) {
      const custom = await answer(url, init);
      if (custom !== undefined) return custom;
    }
    // Photon answers in other languages fall back to the recorded English ones, and routes were recorded
    // without steps.
    const entry =
      fixtures[url] ?? fixtures[url.replace(/([?&]lang=)(?:de|fr|it|default)(?=&|$)/, "$1en").replace("steps=true", "steps=false")];
    return entry ? json(entry) : new Response("{}", { status: 404 });
  };
  return { calls, fetch };
};

let upstream = service();
const readAnyFile = (name) => readFile(path.join(pluginDir, name), "utf8");
// Most tests exercise the geocoders, so the built-in city list is left out unless a test loads it. The
// airport list stays, since without it no code is read as an airport.
const readPluginFile = (name) =>
  name.startsWith("data/") && name !== "data/airports.tsv" ? Promise.reject(new Error("left out")) : readAnyFile(name);
let pluginReadFile = readPluginFile;
const init = (extra = {}) =>
  slot.init({
    template,
    apiBase: API_BASE,
    fetch: (url, opts) => upstream.fetch(url, opts),
    readFile: (name) => pluginReadFile(name),
    ...extra,
  });
await init();

const defaults = Object.fromEntries(slot.settingsSchema.map((field) => [field.key, field.default]));
const configure = (overrides = {}) => slot.configure({ ...defaults, ...overrides });

// A fake clock: a sleep moves it forward when it ends, so the one-request-per-second gates cost no real time.
let clockNow = Date.parse("2026-11-01T12:00:00Z");
const fakeClock = () =>
  _internals.setClock({
    now: () => clockNow,
    sleep: (ms) => {
      const until = clockNow + ms;
      return new Promise((resolve) =>
        setImmediate(() => {
          clockNow = Math.max(clockNow, until);
          resolve();
        }),
      );
    },
  });

const reset = () => {
  _internals.clearCaches();
  _internals.setBudget();
  // Wait for the finished card; the skeleton has its own tests.
  _internals.setPeek(60_000);
  fakeClock();
  configure();
  upstream = service();
  pluginReadFile = readPluginFile;
  delete process.env.DEGOOG_BASE_URL;
};
reset();

const NOW = Date.parse("2026-11-01T12:01:00Z");
const run = (query, context = {}) => slot.execute(query, { locale: "en-US", now: NOW, ...context });

const attr = (html, name) => {
  const match = html.match(new RegExp(`${name}="([^"]*)"`));
  return match ? match[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#123;/g, "{") : null;
};
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const field = (html, mode, name) => {
  const start = html.search(new RegExp(`data-nav-mode-(?:btn|row)="${mode}"`));
  if (start < 0) return null;
  const match = html.slice(start).match(new RegExp(`data-nav-field="${name}">([^<]*)<`));
  return match ? match[1] : null;
};
// The card's heading as read: "New York, United States → Philadelphia, Pennsylvania, United States".
const heading = (html) =>
  (html.match(/<div class="nav-route">([\s\S]*?)<\/div>/)?.[1] ?? "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s*→\s*/g, " → ")
    .trim();
const callsTo = (host) => upstream.calls.filter((call) => new URL(call.url).hostname === host);
const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------- shape, manifest and locales

test("plugin shape matches the degoog slot contract", () => {
  assert.equal(slot.name, "Navigation");
  assert.equal(typeof slot.trigger, "function");
  assert.equal(typeof slot.execute, "function");
  assert.equal(slot.isClientExposed, false);
  assert.equal(slot.supportsNojs, true);
  assert.equal(slot.position, "at-a-glance");
  assert.ok(slot.slotPositions.includes(slot.position));
  assert.equal(defaultExport.slot, slot);
  assert.equal(defaultExport.routes, routes);
  for (const field of slot.settingsSchema) {
    assert.equal(typeof field.default, "string", field.key);
    assert.equal(lookup(locales.en, `navigation.settings.${field.key}.label`), field.label, field.key);
    assert.equal(lookup(locales.en, `navigation.settings.${field.key}.description`), field.description, field.key);
  }
  for (const route of routes) {
    assert.equal(route.method, "get");
    assert.equal(typeof route.handler, "function");
    assert.equal(typeof route.rateLimit, "boolean");
  }
  assert.deepEqual(
    routes.map((route) => [route.path, route.rateLimit]),
    [
      ["/leaflet.js", true],
      ["/leaflet.css", true],
      ["/panel", true],
      ["/tile", false],
    ],
  );
});

test("store manifest lists the plugin as a slot with a semantic version", () => {
  const entry = manifest.plugins.find((item) => item.path === "plugins/navigation");
  assert.ok(entry);
  assert.equal(entry.type, "slot");
  assert.equal(entry.name, "Navigation");
  assert.match(entry.version, /^\d+\.\d+\.\d+$/);
  assert.equal(entry.description, slot.description);
  assert.equal(lookup(locales.en, "navigation.description"), slot.description);
  assert.match(indexSource, new RegExp(`const VERSION = "${entry.version.replace(/\./g, "\\.")}"`));
});

const flatten = (obj, prefix = "") =>
  Object.entries(obj).flatMap(([key, value]) => (typeof value === "object" ? flatten(value, `${prefix}${key}.`) : [`${prefix}${key}`]));

test("every locale carries the same keys as English", () => {
  const english = flatten(locales.en).sort();
  for (const [lang, bank] of Object.entries(locales)) assert.deepEqual(flatten(bank).sort(), english, lang);
});

test("every translation key used in the code exists in English", () => {
  const used = new Set();
  for (const match of indexSource.matchAll(/\btr\(\s*"([a-zA-Z.]+)"/g)) used.add(match[1]);
  for (const match of indexSource.matchAll(/"(labels\.[a-zA-Z]+)"/g)) used.add(match[1]);
  for (const mode of ["car", "bike", "foot", "plane"]) used.add(`modes.${mode}`);
  assert.ok(used.size > 10);
  for (const key of used) assert.equal(typeof lookup(locales.en, `navigation.${key}`), "string", key);
});

test("locale strings need no HTML escaping", () => {
  for (const [lang, bank] of Object.entries(locales)) {
    for (const key of flatten(bank)) assert.doesNotMatch(lookup(bank, key), /[<>"&]/, `${lang}:${key}`);
  }
});

test("script.js carries an exact copy of the shared polyline and tile maths", () => {
  const block = (source) => {
    const start = source.indexOf("// <shared-core>");
    const end = source.indexOf("// </shared-core>");
    assert.ok(start >= 0 && end > start);
    return source
      .slice(start, end)
      .split("\n")
      .map((line) => line.trim())
      .join("\n");
  };
  assert.equal(block(scriptSource), block(indexSource));
});

test("the map follows degoog's dark theme", async () => {
  const css = await readFile(path.join(pluginDir, "style.css"), "utf8");
  // Both ways degoog can be dark: the theme setting, or the system setting when none is chosen.
  assert.ok(css.includes('[data-theme="dark"] .nav-map .leaflet-tile-pane {\n  filter: invert(1) hue-rotate(180deg)'));
  const media = css.slice(css.indexOf("@media (prefers-color-scheme: dark)"));
  assert.match(media, /:root:where\(:not\(\[data-theme="light"\]\)\) \.nav-map \.leaflet-tile-pane \{\s*filter: invert\(1\)/);
  // Only tiles are filtered: the route and markers keep their colours.
  assert.doesNotMatch(css, /\.leaflet-(?:overlay|marker|map)-pane \{[^}]*filter/);
});

test("the vendored Leaflet is the unmodified 1.9.4 release with its licence", async () => {
  const hash = async (name) => createHash("sha256").update(await readFile(path.join(pluginDir, "vendor", "leaflet", name))).digest("hex");
  assert.equal(await hash("leaflet.js"), "db49d009c841f5ca34a888c96511ae936fd9f5533e90d8b2c4d57596f4e5641a");
  assert.equal(await hash("leaflet.css"), "a7837102824184820dfa198d1ebcd109ff6d0ff9a2672a074b9a1b4d147d04c6");
  const licence = await readFile(path.join(pluginDir, "vendor", "leaflet", "LICENSE"), "utf8");
  assert.match(licence, /^BSD 2-Clause License/);
  assert.match(licence, /Volodymyr Agafonkin/);
  assert.ok(Buffer.byteLength(scriptSource) < 16 * 1024);
});

// ---------------------------------------------------------------- triggers

const POSITIVE = [
  ["new york to philadelphia", "new york", "philadelphia"],
  ["Manhattan to Boston", "manhattan", "boston"],
  ["san francisco to los angeles", "san francisco", "los angeles"],
  ["New York To Philadelphia?", "new york", "philadelphia"],
  ["boston → new york", "boston", "new york"],
  ["boston–chicago", null, null],
  ["new york – philadelphia", "new york", "philadelphia"],
  ["directions from brooklyn to newark", "brooklyn", "newark"],
  ["directions to philadelphia from new york", "new york", "philadelphia"],
  ["how far is boston from new york", "new york", "boston"],
  ["how far is it from new york to boston", "new york", "boston"],
  ["how long does it take to drive from new york to boston", "new york", "boston"],
  ["how many miles from new york to boston", "new york", "boston"],
  ["distance between london and paris", "london", "paris"],
  ["portland, oregon to seattle", "portland, oregon", "seattle"],
  ["boston to new york walking", "boston", "new york"],
  ["nyc to boston", "new york", "boston"],
  ["new york to philadelphia in km", "new york", "philadelphia"],
  ["driving directions new york to philadelphia", "new york", "philadelphia"],
  ["zürich to bern", "zürich", "bern"],
  ["são paulo to rio de janeiro", "são paulo", "rio de janeiro"],
  ["wrocław to kraków", "wrocław", "kraków"],
  ["köln to düsseldorf", "köln", "düsseldorf"],
  ["n'djamena to yaoundé", "n'djamena", "yaoundé"],
  ["n’djamena to yaoundé", "n'djamena", "yaoundé"],
  ["st. louis to chicago", "st. louis", "chicago"],
  ["rostov-on-don to moscow", "rostov-on-don", "moscow"],
  ["frankfurt am main to cologne", "frankfurt am main", "cologne"],
  ["the hague to amsterdam", "the hague", "amsterdam"],
  ["portland, or to seattle", "portland, or", "seattle"],
  ["what's the distance between new york and boston", "new york", "boston"],
  ["how to get from new york to boston", "new york", "boston"],
  ["new york to boston by bike", "new york", "boston"],
  ["new york to boston driving distance in km", "new york", "boston"],
  ["directions from 1600 pennsylvania avenue to union station", "1600 pennsylvania avenue", "union station"],
  ["flights from london to new york", "london", "new york"],
  ["london to new york by plane", "london", "new york"],
];

test("trip searches trigger and name both ends", () => {
  for (const [query, from, to] of POSITIVE) {
    if (from === null) continue;
    assert.equal(slot.trigger(query), true, query);
    const parsed = _internals.parse(query);
    assert.equal(parsed.from.text, from, query);
    assert.equal(parsed.to.text, to, query);
  }
});

test("travel modes and units come from the query", () => {
  assert.equal(_internals.parse("boston to new york walking").mode, "foot");
  assert.equal(_internals.parse("new york to boston by bike").mode, "bike");
  assert.equal(_internals.parse("cycling directions from new york to boston").mode, "bike");
  assert.equal(_internals.parse("how long does it take to drive from new york to boston").mode, "car");
  assert.equal(_internals.parse("london to new york by plane").mode, "plane");
  assert.equal(_internals.parse("flight time from london to new york").mode, "plane");
  assert.equal(_internals.parse("new york to philadelphia").mode, null);
  assert.equal(_internals.parse("new york to philadelphia in km").units, "metric");
  assert.equal(_internals.parse("how many miles from new york to boston").units, "imperial");
  assert.equal(_internals.parse("new york to boston driving distance in km").mode, "car");
  assert.equal(_internals.parse("new york to boston driving distance in km").units, "metric");
  assert.equal(_internals.parse("new york to philadelphia").explicit, false);
  assert.equal(_internals.parse("directions from new york to philadelphia").explicit, true);
});

const NEGATIVE = [
  "celsius to fahrenheit",
  "convert pdf to word",
  "inches to cm",
  "usd to eur",
  "markdown to html",
  "python to java",
  "text to speech",
  "9 to 5",
  "how to tie a tie",
  "back to the future",
  "javascript to typescript",
  "welcome to miami",
  "nice to meet you",
  "london to paris train",
  "flights to boston",
  "trip to rome",
  "a to z",
  "to kill a mockingbird",
  "boston to",
  "to boston",
  "from boston",
  "boston",
  "add to cart",
  "introduction to algorithms",
  "guide to paris",
  "door to door",
  "coast to coast",
  "peer to peer",
  "boston to new york to philadelphia",
  "boston to new york via hartford",
  "distance to the moon",
  "5pm boston to chicago",
  "london to paris time",
  "black to white",
  "monday to friday",
  "rags to riches",
  "zero to hero",
  "boston vs chicago",
  "boston or chicago",
  "site:example.com boston to chicago",
  "boston to chicago?!?! <script>",
  "cheap flights from london to new york",
  "",
];

test("other searches with 'to' don't trigger", () => {
  for (const query of NEGATIVE) assert.equal(slot.trigger(query), false, query);
});

test("a mode word in front picks the mode, and the trip is read like a bare one", () => {
  for (const [query, mode] of [
    ["bike chicago to denver", "bike"],
    ["Bike Chicago to Denver", "bike"],
    ["cycling new york to boston", "bike"],
    ["walking new york to philadelphia", "foot"],
    ["walk boston to new york", "foot"],
    ["drive boston to new york", "car"],
    ["fly london to new york", "plane"],
    ["flights london to new york", "plane"],
  ]) {
    const parsed = _internals.parse(query);
    assert.equal(parsed?.mode, mode, query);
    assert.equal(parsed.explicit, false, query);
  }
  for (const query of ["bike to work", "fly me to the moon", "walk to school", "car to cash", "bike shop to mall", "drive 5 miles to boston"]) {
    assert.equal(slot.trigger(query), false, query);
  }
  configure({ bareTriggers: "false" });
  try {
    assert.equal(slot.trigger("bike chicago to denver"), false, "a mode word is no keyword");
  } finally {
    configure();
  }
});

test("addresses trigger on their own and keep their numbers", () => {
  const cases = [
    ["123 something street chicago il to 456 another avenue chicago il", "123 something street chicago il", "456 another avenue chicago il"],
    ["233 south wacker drive chicago il to 875 north michigan avenue chicago il", "233 south wacker drive chicago il", "875 north michigan avenue chicago il"],
    ["350 5th avenue new york to 1 wall street new york", "350 5th avenue new york", "1 wall street new york"],
    ["hauptstraße 5 berlin to alexanderplatz 1 berlin", "hauptstraße 5 berlin", "alexanderplatz 1 berlin"],
    ["123 main st, chicago, il to 456 ocean drive", "123 main st, chicago, il", "456 ocean drive"],
    ["12 rue de rivoli paris to 5 avenue anatole france paris", "12 rue de rivoli paris", "5 avenue anatole france paris"],
  ];
  for (const [query, from, to] of cases) {
    const parsed = _internals.parse(query);
    assert.ok(parsed, query);
    assert.equal(parsed.from.text, from, query);
    assert.equal(parsed.to.text, to, query);
    assert.equal(parsed.from.address && parsed.to.address, true, query);
  }
  // "drive" ends the street name here, not a request for the driving route.
  assert.equal(_internals.parse("123 main street chicago to 456 ocean drive").mode, null);
  for (const query of ["9 to 5", "100 to 200 street", "top 10 streets to visit", "route 66 to chicago", "1 to 10", "page 5 to page 9"]) {
    assert.equal(slot.trigger(query), false, query);
  }
  assert.equal(_internals.isAddress(["5", "avenue"]), true);
  assert.equal(_internals.isAddress(["chicago", "il"]), false);
  assert.equal(_internals.isAddress(["hauptstraße", "5"]), true);
  configure({ bareTriggers: "false" });
  try {
    assert.equal(slot.trigger("123 something street chicago il to 456 another avenue chicago il"), true, "addresses are explicit enough");
    assert.equal(slot.trigger("new york to philadelphia"), false);
  } finally {
    configure();
  }
});

test("airport codes in capitals, or with the word airport, are airports", () => {
  assert.ok(_internals.airportCount() > 3000);
  for (const [query, from, to] of [
    ["Chicago to LAX", "chicago", "LAX"],
    ["SFO to JFK", "SFO", "JFK"],
    ["lax airport to jfk airport", "LAX", "JFK"],
    ["NYC to LAX", "new york", "LAX"],
    // AMD and MAD are currency codes too, but only one side is.
    ["AMD to DEL", "AMD", "DEL"],
    ["chicago to MAD", "chicago", "MAD"],
    // Time-zone codes need a flight word or the word airport.
    ["flights chicago to IST", "chicago", "IST"],
    ["chicago to IST airport", "chicago", "IST"],
    ["flights MAD to HNL", "MAD", "HNL"],
    // An address on the other side doesn't turn the airport back into a place name.
    ["123 main street chicago to LAX", "123 main street chicago", "LAX"],
  ]) {
    const parsed = _internals.parse(query);
    assert.equal(parsed?.from.text, from, query);
    assert.equal(parsed.to.text, to, query);
    assert.equal(parsed.to.airport, true, query);
  }
  assert.equal(_internals.parse("123 main street chicago to LAX").from.address, true);
  assert.equal(_internals.parse("distance to LAX").to.airport, true);
  // Lowercase three-letter words stay places, and capitals that mean something else keep that meaning.
  assert.equal(_internals.parse("chicago to lax").to.airport, undefined);
  assert.equal(_internals.parse("dog to cat")?.to.airport, undefined);
  assert.equal(_internals.parse("NYC to boston").from.text, "new york");
  for (const query of [
    "USD to EUR",
    "PST to EST",
    "EST to PST",
    "UTC to JST",
    "GMT to IST",
    "CET to EST",
    "PDT to MDT",
    "MXN to BRL",
    "MAD to HNL",
    "ABC to XYZ",
    "CMYK to RGB",
    "PST to London",
    "IST to London",
    "london to pst",
    "chicago to IST",
    "PNG to JPG",
  ]) {
    assert.equal(slot.trigger(query), false, query);
  }
});

test("postcodes trigger on their own, and number ranges don't", () => {
  for (const [query, from, to] of [
    ["distance 10001 to 19103", "10001", "19103"],
    ["directions from 10001-1234 to 19103", "10001-1234", "19103"],
    ["10001 to 19103 distance", "10001", "19103"],
    ["sw1a 1aa to ec1a 1bb", "SW1A 1AA", "EC1A 1BB"],
    ["m5v 3l9 to h2x 1y4", "M5V 3L9", "H2X 1Y4"],
    ["10001 to philadelphia", "10001", "philadelphia"],
  ]) {
    const parsed = _internals.parse(query);
    assert.ok(parsed, query);
    assert.equal(parsed.from.text, from, query);
    assert.equal(parsed.to.text, to, query);
  }
  assert.equal(_internals.parse("sw1a 1aa to ec1a 1bb").from.country, "gb");
  assert.equal(_internals.parse("m5v 3l9 to h2x 1y4").from.country, "ca");
  assert.equal(_internals.parse("distance to 10001").to.postcode, true);
  // Two five-digit numbers on their own are more often about the numbers.
  for (const query of ["10000 to 20000", "1 to 10", "2000 to 3000", "12345 to 54321 steps", "10001 to 10001", "12345 to 54321", "32768 to 65536", "10001 to 19103"]) {
    assert.equal(slot.trigger(query), false, query);
  }
});

test("a short address next to a full one is an address too", () => {
  const parsed = _internals.parse("233 south wacker drive chicago il to 875 n michigan");
  assert.equal(parsed.to.address, true);
  assert.equal(parsed.to.text, "875 n michigan");
  const both = _internals.parse("300 s college bloomington in to 107 s indiana bloomington in");
  assert.equal(both.from.address && both.to.address, true);
  // On its own, a number and a word stay a normal search.
  for (const query of ["875 n michigan to chicago", "5 cups flour to 2 cups sugar"]) {
    assert.equal(_internals.parse(query)?.from.address ?? false, false, query);
  }
});

test("searches with only a destination start from the visitor's position", () => {
  for (const [query, to] of [
    ["distance to chicago", "chicago"],
    ["how far is chicago", "chicago"],
    ["how far to chicago", "chicago"],
    ["directions to boston", "boston"],
    ["navigate to boston", "boston"],
    ["directions to 350 5th avenue new york", "350 5th avenue new york"],
    ["walking directions to boston", "boston"],
    ["how far is it to chicago", "chicago"],
    ["how far away is chicago", "chicago"],
    ["how long to drive to chicago", "chicago"],
    ["how long does it take to get to boston", "boston"],
    ["how long is the drive to boston", "boston"],
    ["how many miles to boston", "boston"],
    ["how many hours to boston", "boston"],
    ["travel time to boston", "boston"],
    ["commute to boston", "boston"],
    ["take me to boston", "boston"],
    ["distance from here to chicago", "chicago"],
    ["directions from my location to boston", "boston"],
    ["distance to chicago from here", "chicago"],
    ["here to chicago", "chicago"],
    ["drive to chicago", "chicago"],
    ["walk to boston", "boston"],
    ["fly to london", "london"],
  ]) {
    const parsed = _internals.parse(query);
    assert.ok(parsed?.here, query);
    assert.equal(parsed.from.here, true);
    assert.equal(parsed.to.text, to, query);
  }
  assert.equal(_internals.parse("walking directions to boston").mode, "foot");
  assert.equal(_internals.parse("drive to chicago").mode, "car");
  assert.equal(_internals.parse("how long is the drive to boston").mode, "car");
  for (const query of [
    "to chicago",
    "chicago",
    "distance to the moon",
    "how far is it",
    "directions to",
    "how far is too far",
    "walk to school",
    "take me to church",
    "bike to work",
    "how long to bake a cake",
    "how long does it take to boil an egg",
    "trip to rome",
    "me to you",
    "new york to here",
  ]) {
    assert.equal(slot.trigger(query), false, query);
  }
});

test("bare place pairs can be turned off without losing explicit forms", () => {
  configure({ bareTriggers: "false" });
  try {
    assert.equal(slot.trigger("new york to philadelphia"), false);
    assert.equal(slot.trigger("directions new york to philadelphia"), true);
    assert.equal(slot.trigger("how far is boston from new york"), true);
    assert.equal(slot.trigger("distance between london and paris"), true);
  } finally {
    configure();
  }
});

test("long queries are refused quickly and trigger never touches the network", () => {
  const original = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("network");
  };
  upstream = service({ fail: true });
  try {
    assert.equal(slot.trigger(`${"boston ".repeat(30)}to chicago`), false);
    assert.equal(slot.trigger(`${"a".repeat(161)} to chicago`), false);
    const time = (size) => {
      const query = `${"boston ".repeat(size)}to chicago`;
      const start = process.hrtime.bigint();
      for (let i = 0; i < 50; i += 1) _internals.parse(query);
      return Number(process.hrtime.bigint() - start) / 1e6;
    };
    const small = time(1500);
    const big = time(12000);
    assert.ok(big < 200, `${big} ms`);
    assert.ok(big < small * 8 + 20, `${small} → ${big} ms`);
    const start = Date.now();
    for (let i = 0; i < 2000; i += 1) slot.trigger(`new york to philadelphia ${i % 2 ? "walking" : "in km"}`);
    assert.ok(Date.now() - start < 1000);
    assert.equal(upstream.calls.length, 0);
  } finally {
    globalThis.fetch = original;
    upstream = service();
  }
});

test("folding ignores case, accents, apostrophes and common abbreviations", () => {
  assert.equal(_internals.fold("Zürich"), "zurich");
  assert.equal(_internals.fold("Wrocław"), "wroclaw");
  assert.equal(_internals.fold("St. Louis"), "saint louis");
  assert.equal(_internals.fold("N’Djamena"), "ndjamena");
  assert.equal(_internals.fold("Rostov-on-Don"), "rostov on don");
  assert.equal(_internals.fold("Mt. Vernon"), "mount vernon");
  assert.deepEqual(
    _internals.readings({ text: "portland, oregon", key: "portland oregon" }).map((r) => [r.name, r.qualifier]),
    [
      ["portland oregon", null],
      ["portland", "oregon"],
    ],
  );
  assert.deepEqual(
    _internals.readings({ text: "london ontario", key: "london ontario" }).map((r) => [r.name, r.qualifier]),
    [
      ["london ontario", null],
      ["london", "ontario"],
    ],
  );
});

// ---------------------------------------------------------------- geocoding

test("each side is looked up on Photon by name only, with an identifying User-Agent", async () => {
  reset();
  const { html } = await run("new york to philadelphia");
  assert.ok(html);
  const photon = callsTo("photon.komoot.io");
  assert.equal(photon.length, 2);
  for (const call of photon) {
    const url = new URL(call.url);
    assert.equal(`${url.origin}${url.pathname}`, "https://photon.komoot.io/api/");
    assert.deepEqual([...new Set(url.searchParams.keys())].sort(), ["lang", "layer", "limit", "q"]);
    assert.deepEqual(url.searchParams.getAll("layer"), ["city", "district"]);
    assert.equal(url.searchParams.get("lang"), "en");
    assert.equal(call.headers["User-Agent"], _internals.userAgent);
    assert.match(_internals.userAgent, /^degoog-navigation\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/EthanC\/degoog-extensions\)$/);
  }
  assert.deepEqual(photon.map((call) => new URL(call.url).searchParams.get("q")).sort(), ["new york", "philadelphia"]);
});

test("explicit searches look up any kind of place and only send the place text", async () => {
  reset();
  await run("directions from heathrow airport to london");
  const photon = callsTo("photon.komoot.io");
  assert.ok(photon.length >= 2);
  for (const call of photon) {
    const url = new URL(call.url);
    assert.equal(url.searchParams.getAll("layer").length, 0);
    assert.doesNotMatch(url.searchParams.get("q"), /directions|from|\bto\b/);
  }
});

test("Photon languages follow the visitor, and other languages get English names", async () => {
  reset();
  await run("new york to philadelphia", { locale: "de-DE" });
  assert.ok(callsTo("photon.komoot.io").every((call) => new URL(call.url).searchParams.get("lang") === "de"));
  reset();
  await run("new york to philadelphia", { locale: "es-ES" });
  assert.ok(callsTo("photon.komoot.io").every((call) => new URL(call.url).searchParams.get("lang") === "en"));
});

const langsFor = (q) =>
  callsTo("photon.komoot.io")
    .filter((call) => new URL(call.url).searchParams.get("q") === q)
    .map((call) => new URL(call.url).searchParams.get("lang"));

test("a name from another language finds the right place: Bern for a French visitor", async () => {
  reset();
  const { html } = await run("zürich to bern", { locale: "fr-FR" });
  // Photon calls Bern "Berne" in French, so only the English answer carries the typed name.
  assert.equal(attr(html, "data-nav-from"), "Zurich");
  assert.equal(attr(html, "data-nav-to"), "Berne");
  assert.equal(heading(html), "Zurich, Suisse → Berne, Suisse");
  assert.deepEqual(langsFor("bern"), ["fr", "en"]);
  assert.deepEqual(langsFor("zürich"), ["fr"]);
});

test("a village with the English name doesn't beat the city a German visitor meant", async () => {
  reset();
  const { html } = await run("munich to berlin", { locale: "de-DE" });
  assert.equal(attr(html, "data-nav-from"), "München");
  assert.equal(heading(html), "München, Bayern, Deutschland → Berlin, Deutschland");
  assert.deepEqual(langsFor("munich"), ["de", "en"]);
});

test("visitors in languages Photon lacks get English names, and local names still work", async () => {
  reset();
  const english = await run("the hague to amsterdam", { locale: "nl-NL" });
  assert.equal(heading(english.html), "The Hague, South Holland, Netherlands → Amsterdam, North Holland, Netherlands");
  assert.deepEqual(langsFor("the hague"), ["en"]);
  const local = await run("den haag to amsterdam", { locale: "nl-NL" });
  assert.equal(attr(local.html, "data-nav-from"), "The Hague");
  assert.deepEqual(langsFor("den haag"), ["en", "default"]);
});

test("a custom geocoder address is used", async () => {
  reset();
  configure({ geocoderUrl: "https://photon.example.test/" });
  await run("new york to philadelphia");
  assert.ok(upstream.calls.some((call) => call.url.startsWith("https://photon.example.test/api/?")));
  assert.equal(callsTo("photon.komoot.io").length, 0);
  configure({ geocoderUrl: "javascript:alert(1)" });
  assert.equal(_internals.settings().geocoderUrl, "https://photon.komoot.io");
  configure({ geocoderUrl: "https://user:pass@photon.example.test" });
  assert.equal(_internals.settings().geocoderUrl, "https://photon.komoot.io");
});

test("the geocoder's ranking plus closeness picks Manhattan, New York", async () => {
  reset();
  const { html } = await run("manhattan to boston");
  assert.equal(attr(html, "data-nav-from"), "Manhattan");
  assert.equal(attr(html, "data-nav-to"), "Boston");
  assert.equal(heading(html), "Manhattan, New York, United States → Boston, Massachusetts, United States");
  assert.equal(attr(html, "data-nav-from-ll").split(",")[0].slice(0, 5), "40.75");
});

test("bigger places win when names clash", () => {
  const place = (name, kind, lat, lon, state) => ({ name, kind, lat, lon, state, country: "United States", cc: "US" });
  const chicago = [place("Chicago", "city", 41.88, -87.63, "Illinois")];
  // Photon lists Denver, Colorado first, then a village in Iowa that is much closer to Chicago.
  const denvers = [place("Denver", "city", 39.74, -104.99, "Colorado"), place("Denver", "village", 42.67, -92.33, "Iowa"), place("Denver", "hamlet", 35.53, -81.03, "North Carolina")];
  assert.equal(_internals.pickPair(denvers, chicago).from.state, "Colorado");
  // A suburb that is ranked first and close by still beats a town ranked lower and far away.
  const manhattans = [place("Manhattan", "suburb", 40.78, -73.97, "New York"), place("Manhattan", "town", 45.86, -111.33, "Montana")];
  const boston = [place("Boston", "city", 42.36, -71.06, "Massachusetts")];
  assert.equal(_internals.pickPair(manhattans, boston).from.state, "New York");
  const portlands = [place("Portland", "city", 45.52, -122.68, "Oregon"), place("Portland", "city", 43.66, -70.26, "Maine")];
  assert.equal(_internals.pickPair(portlands, [place("Seattle", "city", 47.6, -122.33, "Washington")]).from.state, "Oregon");
});

test("a state after a comma picks Portland, Oregon", async () => {
  reset();
  const { html } = await run("portland, oregon to seattle");
  assert.equal(attr(html, "data-nav-from"), "Portland");
  assert.equal(heading(html), "Portland, Oregon, United States → Seattle, Washington, United States");
});

test("a local name typed by the visitor is found and shown in the visitor's language", async () => {
  reset();
  const { html } = await run("köln to düsseldorf");
  assert.equal(attr(html, "data-nav-from"), "Cologne");
  assert.equal(attr(html, "data-nav-to"), "Dusseldorf");
  const langs = callsTo("photon.komoot.io")
    .filter((call) => new URL(call.url).searchParams.get("q") === "köln")
    .map((call) => new URL(call.url).searchParams.get("lang"));
  assert.deepEqual(langs, ["en", "default"]);
});

test("a side that is no town or city shows no panel and costs no routing request", async () => {
  reset();
  assert.equal(slot.trigger("mobile to desktop"), true);
  const { html } = await run("mobile to desktop");
  assert.equal(html, "");
  assert.equal(callsTo("routing.openstreetmap.de").length, 0);
});

test("explicit searches prefer a town over a landmark of the same name", async () => {
  reset();
  const feature = (name, value, type, lon) => ({
    geometry: { coordinates: [lon, 41.9] },
    properties: { osm_id: lon, osm_type: "N", osm_key: value === "city" ? "place" : "amenity", osm_value: value, type, name, state: "Illinois", country: "United States", countrycode: "US" },
  });
  upstream = service({
    answer: (url) => {
      if (!url.includes("photon.komoot.io")) return undefined;
      const q = new URL(url).searchParams.get("q");
      const features = q === "chicago" ? [feature("Chicago", "restaurant", "house", -80), feature("Chicago", "city", "city", -87.63)] : [feature("Milwaukee", "city", "city", -87.91)];
      return json({ status: 200, body: { features } });
    },
  });
  const { html } = await run("directions from chicago to milwaukee");
  assert.match(new URL(attr(html, "href")).searchParams.get("route"), /^41\.90000,-87\.63000;/);
});

test("fuzzy geocoder answers are not taken for the place", () => {
  const features = [
    { name: "Worden", osm_value: "village", type: "city" },
    { name: "Wordsley", osm_value: "village", type: "district" },
  ].map((p, i) => ({ geometry: { coordinates: [-89 + i, 38] }, properties: { ...p, osm_id: i, osm_type: "N", state: "Illinois", countrycode: "US" } }));
  const candidates = _internals.photonCandidates({ features });
  assert.equal(candidates.length, 2);
  assert.ok(candidates.every((c) => c.settlement));
  assert.ok(!candidates.some((c) => _internals.fold(c.name) === "word"));
  // Photon's city layer decides; Tokyo is tagged place=province, hamlets stay out.
  const [tokyo, hamlet, state] = _internals.photonCandidates({
    features: [
      { osm_value: "province", type: "city", name: "Tokyo" },
      { osm_value: "hamlet", type: "district", name: "Tokyo" },
      { osm_value: "state", type: "state", name: "Tokyo" },
    ].map((p, i) => ({ geometry: { coordinates: [139.7, 35.7] }, properties: { ...p, osm_id: i, osm_type: "R", osm_key: "place" } })),
  });
  assert.deepEqual([tokyo.settlement, hamlet.settlement, state.settlement], [true, false, false]);
});

test("lookups are cached, misses too, but failures are not", async () => {
  reset();
  await run("new york to philadelphia");
  const first = callsTo("photon.komoot.io").length;
  await run("new york to philadelphia");
  assert.equal(callsTo("photon.komoot.io").length, first);
  await run("mobile to desktop");
  const misses = callsTo("photon.komoot.io").length;
  await run("mobile to desktop");
  assert.equal(callsTo("photon.komoot.io").length, misses);

  reset();
  upstream = service({ fail: true });
  assert.equal((await run("new york to philadelphia")).html, "");
  upstream = service();
  // The failure wasn't cached: the places are looked up again (from Nominatim while Photon rests).
  assert.ok((await run("new york to philadelphia")).html);
  assert.equal(callsTo("photon.komoot.io").length + callsTo("nominatim.openstreetmap.org").length, 2);
});

test("two renders of the same search share one set of requests", async () => {
  reset();
  const [a, b] = await Promise.all([run("new york to philadelphia"), run("new york to philadelphia")]);
  assert.ok(a.html && b.html);
  assert.equal(callsTo("photon.komoot.io").length, 2);
  assert.equal(callsTo("routing.openstreetmap.de").length, 3);
});

test("degoog's shared cache is used with hashed keys and JSON values, and its failures are survived", async () => {
  reset();
  const stores = new Map();
  const useCache = (namespace, ttl) => {
    assert.match(namespace, /^ext:navigation:/);
    assert.ok(ttl > 0);
    const map = stores.get(namespace) ?? new Map();
    stores.set(namespace, map);
    return {
      get: async (key) => (map.has(key) ? JSON.parse(map.get(key)) : null),
      set: async (key, value) => {
        map.set(key, JSON.stringify(value));
      },
    };
  };
  init({ useCache });
  try {
    await run("new york to philadelphia");
    assert.ok(stores.size >= 2);
    for (const map of stores.values()) {
      for (const key of map.keys()) assert.match(key, /^[0-9a-f]{64}$/);
    }
    const calls = upstream.calls.length;
    _internals.clearCaches();
    await run("new york to philadelphia");
    assert.equal(upstream.calls.length, calls);

    init({
      useCache: () => ({
        get: async () => {
          throw new Error("valkey down");
        },
        set: async () => {
          throw new Error("valkey down");
        },
      }),
    });
    assert.ok((await run("new york to philadelphia")).html);
  } finally {
    init();
  }
});

test("addresses are looked up whole and labelled with their street and number", async () => {
  reset();
  const { html } = await run("233 south wacker drive chicago il to 875 north michigan avenue chicago il");
  assert.equal(attr(html, "data-nav-from"), "233 South Wacker Drive");
  assert.equal(attr(html, "data-nav-to"), "875 North Michigan Avenue");
  assert.equal(heading(html), "233 South Wacker Drive, Chicago, Illinois → 875 North Michigan Avenue, Chicago, Illinois");
  assert.match(field(html, "car", "duration"), /min$/);
  assert.doesNotMatch(html, /data-nav-mode-btn="plane"/, "no flight for a trip across town");
  const photon = callsTo("photon.komoot.io").map((call) => new URL(call.url).searchParams);
  assert.deepEqual(photon.map((params) => params.get("q")).sort(), ["233 south wacker drive chicago il", "875 north michigan avenue chicago il"]);
  assert.ok(photon.every((params) => !params.has("layer")));
});

test("airports come from the built-in list, without a geocoder, and the card opens on the flight", async () => {
  reset();
  configure({ geocoder: "nominatim" });
  const { html } = await run("new york to LAX");
  assert.equal(heading(html), "New York, United States → Los Angeles International Airport, California, United States");
  assert.match(html, /data-nav-mode-btn="plane" aria-pressed="true"/);
  assert.match(html, /<a href="https:\/\/ourairports\.com\/"[^>]*>OurAirports<\/a>/);
  const asked = callsTo("nominatim.openstreetmap.org").map((call) => new URL(call.url).searchParams.get("q"));
  assert.deepEqual(asked, ["new york"]);
  // A code that no airport with scheduled flights has is no airport, and no place either.
  assert.equal((await run("new york to QQQ")).html, "");
});

test("postcodes are looked up as postcodes, in the country their format or the visitor's locale gives", async () => {
  reset();
  configure({ geocoder: "nominatim" });
  const place = (postcode, city, state, lat, lon) => ({
    osm_type: "relation", osm_id: Number(postcode.replace(/\D/g, "")) || 1, lat: String(lat), lon: String(lon), addresstype: "postcode",
    name: postcode, address: { postcode, city, state, country: "United States", country_code: "us" },
  });
  upstream = service({
    answer: (url) => {
      if (!url.includes("nominatim.openstreetmap.org")) return undefined;
      const code = new URL(url).searchParams.get("postalcode");
      return json({ status: 200, body: code === "10001" ? [place("10001", "New York", "New York", 40.75, -73.99)] : [place("19103", "Philadelphia", "Pennsylvania", 39.95, -75.17)] });
    },
  });
  const { html } = await run("distance 10001 to 19103");
  assert.equal(heading(html), "10001, New York → 19103, Philadelphia, Pennsylvania");
  const calls = callsTo("nominatim.openstreetmap.org").map((call) => new URL(call.url).searchParams);
  assert.ok(calls.every((params) => params.get("countrycodes") === "us" && !params.has("q")));
  reset();
  configure({ geocoder: "nominatim" });
  upstream = service({ answer: () => json({ status: 200, body: [] }) });
  await run("distance 10115 to 80331", { locale: "de-DE" });
  assert.ok(callsTo("nominatim.openstreetmap.org").every((call) => new URL(call.url).searchParams.get("countrycodes") === "de"));
});

test("five-digit postcodes are cached per country, since they are looked up in the visitor's", async () => {
  reset();
  upstream = service({ answer: (url) => (url.includes("photon.komoot.io") ? json({ status: 200, body: { features: [] } }) : undefined) });
  await run("distance 90210 to 10001", { locale: "en-GB" });
  await run("distance 90210 to 10001", { locale: "en-US" });
  await run("distance 90210 to 10001", { locale: "en-US" });
  const asked = callsTo("photon.komoot.io").filter((call) => new URL(call.url).searchParams.get("q") === "90210");
  // Photon is asked in English both times, so only the country tells the two apart.
  assert.equal(asked.length, 2);
});

test("an address without a town is looked up again in the other address's town", async () => {
  reset();
  const house = (housenumber, street, city, state, lon) => ({
    geometry: { coordinates: [lon, 41.9] },
    properties: { osm_id: Math.round(Math.abs(lon) * 1000), osm_type: "N", osm_key: "building", osm_value: "yes", type: "house", housenumber, street, city, state, country: "United States", countrycode: "US" },
  });
  upstream = service({
    answer: (url) => {
      if (!url.includes("photon.komoot.io")) return undefined;
      const q = new URL(url).searchParams.get("q");
      if (q.startsWith("233")) return json({ status: 200, body: { features: [house("233", "South Wacker Drive", "Chicago", "Illinois", -87.636)] } });
      // Without a town, the geocoder finds the same street somewhere else.
      if (q === "875 n michigan") return json({ status: 200, body: { features: [house("875", "North Michigan Street", "Elsewhere", "Indiana", -86.25)] } });
      if (q === "875 n michigan, Chicago, Illinois") return json({ status: 200, body: { features: [house("875", "North Michigan Avenue", "Chicago", "Illinois", -87.624)] } });
      return json({ status: 200, body: { features: [] } });
    },
  });
  const { html } = await run("233 south wacker drive chicago il to 875 n michigan");
  assert.equal(heading(html), "233 South Wacker Drive, Chicago, Illinois → 875 North Michigan Avenue, Chicago, Illinois");
  assert.ok(callsTo("photon.komoot.io").some((call) => new URL(call.url).searchParams.get("q") === "875 n michigan, Chicago, Illinois"));
});

test("an address must be on the typed street; a similar name or the town's name doesn't count", async () => {
  reset();
  const feature = (props, lon) => ({
    geometry: { coordinates: [lon, 39.17] },
    properties: { osm_id: Math.round(Math.abs(lon) * 10000), osm_type: "N", osm_key: "building", osm_value: "yes", city: "Bloomington", state: "Indiana", country: "United States", countrycode: "US", ...props },
  });
  upstream = service({
    answer: (url) => {
      if (!url.includes("photon.komoot.io")) return undefined;
      const q = new URL(url).searchParams.get("q");
      if (q.startsWith("300")) {
        return json({
          status: 200,
          body: {
            features: [
              feature({ type: "house", housenumber: "300", street: "South College Mall Road", name: "Coffee shop" }, -86.49),
              feature({ type: "house", housenumber: "300", street: "South Bloomington Street", city: "Greencastle" }, -86.86),
              feature({ type: "street", name: "South College Avenue" }, -86.535),
            ],
          },
        });
      }
      return json({ status: 200, body: { features: [feature({ type: "house", housenumber: "107", street: "South Indiana Avenue" }, -86.526)] } });
    },
  });
  const { html } = await run("300 south college bloomington in to 107 s indiana ave bloomington in");
  // No house 300 on South College Avenue in the data: the street is used, with the typed number.
  assert.match(heading(html), /^300 South College Avenue, Bloomington, Indiana → 107 South Indiana Avenue, Bloomington, Indiana$/);
});

test("an address guess is cached only when every follow-up search got an answer", async () => {
  const query = "233 south wacker drive chicago il to 875 north michigan avenue chicago il";
  const typed = new Set(["233 south wacker drive chicago il", "875 north michigan avenue chicago il"]);
  // Each typed address finds only a house on another street, so the follow-up searches decide.
  const house = (lon) => ({
    geometry: { coordinates: [lon, 41.88] },
    properties: { osm_id: Math.round(Math.abs(lon) * 1000), osm_type: "N", osm_key: "building", osm_value: "yes", type: "house", housenumber: "1", street: "Other Street", city: "Chicago", state: "Illinois", country: "United States", countrycode: "US" },
  });
  for (const refused of [false, true]) {
    reset();
    upstream = service({
      answer: (url) => {
        if (!url.includes("photon.komoot.io")) return undefined;
        const q = new URL(url).searchParams.get("q");
        if (!typed.has(q)) return json({ status: 200, body: { features: [] } });
        return json({ status: 200, body: { features: [house(q.startsWith("233") ? -87.63 : -87.62)] } });
      },
    });
    for (let i = 0; i < 2; i += 1) {
      // Only the two typed searches fit in this minute's budget, so the follow-ups are refused.
      if (refused) Object.assign(_internals.budgets.geocode, { start: clockNow, used: _internals.limits.budgets.geocode - 2 });
      const { html } = await run(query);
      assert.ok(html, String(refused));
    }
    const asked = callsTo("photon.komoot.io").filter((call) => typed.has(new URL(call.url).searchParams.get("q")));
    assert.equal(asked.length, refused ? 4 : 2, refused ? "a guess made without the follow-ups is looked up again" : "a full answer is cached");
  }
});

test("one failed Photon request, or one cut short by the deadline, doesn't send everyone to Nominatim", async () => {
  const nominatim = (url) =>
    json(fixtures[url] ?? fixtures[Object.keys(fixtures).find((k) => k.includes("nominatim") && new URL(k).searchParams.get("q") === new URL(url).searchParams.get("q"))]);
  reset();
  let failures = 1;
  upstream = service({
    answer: (url) => {
      if (url.includes("nominatim.openstreetmap.org")) return nominatim(url);
      if (url.includes("photon.komoot.io") && failures > 0) {
        failures -= 1;
        return new Response("bad gateway", { status: 502 });
      }
      return undefined;
    },
  });
  const { html } = await run("new york to philadelphia");
  // The side that failed still gets its place, from Nominatim.
  assert.ok(attr(html, "data-nav-from"));
  assert.equal(callsTo("nominatim.openstreetmap.org").length, 1);
  assert.equal(_internals.photonHealth.downUntil, 0);
  // Three failures within a minute leave Photon alone for a while.
  reset();
  upstream = service({
    answer: (url) => {
      if (url.includes("nominatim.openstreetmap.org")) return nominatim(url);
      if (url.includes("photon.komoot.io")) return new Response("bad gateway", { status: 502 });
      return undefined;
    },
  });
  await run("new york to philadelphia");
  await run("directions from boston to new york");
  assert.ok(_internals.photonHealth.downUntil > clockNow);
  // A request the deadline cut short says nothing about the server.
  reset();
  _internals.setBudget(1500);
  upstream = service({ answer: (url) => (url.includes("photon.komoot.io") ? new Promise(() => {}) : undefined) });
  try {
    assert.equal((await run("new york to philadelphia")).html, "");
  } finally {
    _internals.setBudget();
  }
  assert.equal(_internals.photonHealth.failures, 0);
  assert.equal(_internals.photonHealth.downUntil, 0);
  assert.equal(callsTo("nominatim.openstreetmap.org").length, 0);
});

test("cached places expire on the plugin's clock", async () => {
  reset();
  await run("new york to philadelphia");
  const first = callsTo("photon.komoot.io").length;
  assert.ok(first >= 2);
  await run("new york to philadelphia");
  assert.equal(callsTo("photon.komoot.io").length, first);
  clockNow += 25 * 3600 * 1000;
  await run("new york to philadelphia");
  assert.equal(callsTo("photon.komoot.io").length, first * 2);
});

test("the house with the typed number wins over a neighbour the geocoder ranked first", async () => {
  reset();
  const house = (housenumber, street, lon) => ({
    geometry: { coordinates: [lon, 52.52] },
    properties: { osm_id: lon * 1000, osm_type: "N", osm_key: "building", osm_value: "yes", type: "house", housenumber, street, city: "Berlin", state: "Berlin", country: "Germany", countrycode: "DE" },
  });
  upstream = service({
    answer: (url) => {
      if (!url.includes("photon.komoot.io")) return undefined;
      const q = new URL(url).searchParams.get("q");
      const features = q.startsWith("alexanderplatz") ? [house("2", "Dircksenstraße", 13.41), house("1", "Alexanderplatz", 13.413)] : [house("5", "Hauptstraße", 13.35)];
      return json({ status: 200, body: { features } });
    },
  });
  const { html } = await run("hauptstraße 5 berlin to alexanderplatz 1 berlin");
  assert.equal(attr(html, "data-nav-to"), "Alexanderplatz 1");
  assert.equal(attr(html, "data-nav-from"), "Hauptstraße 5");
});

test("a destination-only search finds the destination, then asks for the visitor's position", async () => {
  reset();
  const { title, html } = await run("distance to new york");
  assert.equal(title, "");
  // Only the destination is looked up, as a town or city, before anyone is asked for their position.
  assert.equal(upstream.calls.length, 1);
  assert.deepEqual(new URL(upstream.calls[0].url).searchParams.getAll("layer"), ["city", "district"]);
  assert.match(html, /data-nav-locate="[^"]*\/panel\?q=distance\+to\+new\+york&amp;l=en-US"/);
  assert.match(html, /data-nav-locate-state="finding"/);
  assert.equal(heading(html), "Your location → New York, United States");
  assert.match(html, /data-nav-msg-denied="Allow location access for this site in your browser, then try again\."/);
  assert.match(html, /data-nav-msg-insecure="Your browser shares your location only with sites on a secure \(https\) connection\."/);
  assert.match(html, /<button type="button" class="nav-retry" data-nav-locate-retry hidden>Try again<\/button>/);
  assert.equal((await run("distance to new york", { nojs: true })).html, "", "no-JS pages can't ask for a position");
  // A destination that is no town or city never asks for the position.
  assert.equal((await run("drive to desktop")).html, "");
});

test("the panel route builds the trip from the visitor's rounded position", async () => {
  reset();
  upstream = service({
    answer: (url) => {
      if (!url.includes("photon.komoot.io")) return undefined;
      return json({
        status: 200,
        body: { features: [{ geometry: { coordinates: [-71.0589, 42.3601] }, properties: { osm_id: 1, osm_type: "R", osm_key: "place", osm_value: "city", type: "city", name: "Boston", state: "Massachusetts", country: "United States", countrycode: "US" } }] },
      });
    },
  });
  const panelRoute = routes.find((route) => route.path === "/panel");
  const get = (params) => panelRoute.handler(new Request(`http://localhost${API_BASE}/panel?${new URLSearchParams({ q: "distance to boston", l: "en-US", ...params })}`));
  const ask = await get({});
  assert.equal(ask.status, 200, "without a position, the card that asks for one");
  assert.match(await ask.text(), /data-nav-locate=/);
  assert.equal((await get({ from: "north" })).status, 204);
  assert.equal((await get({ from: "91,0" })).status, 204);
  const response = await get({ from: "40.712345,-74.006789" });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.equal(heading(html), "Your location → Boston, Massachusetts, United States");
  const routing = callsTo("routing.openstreetmap.de");
  assert.ok(routing.length > 0);
  // Only the rounded position leaves the server, and never to the geocoder.
  assert.ok(routing.every((call) => call.url.includes("/-74.007000,40.712000;")), routing[0]?.url);
  assert.ok(callsTo("photon.komoot.io").every((call) => !call.url.includes("40.71")));
  assert.deepEqual(_internals.origin("40.712345,-74.006789"), { lat: 40.712, lon: -74.007 });
  assert.equal(_internals.origin("40.7,-200"), null);
});

test("the built-in city list is GeoNames cities of 100,000 people or more", async () => {
  const text = await readFile(path.join(pluginDir, "data", "cities.tsv"), "utf8");
  assert.ok(Buffer.byteLength(text) < 700 * 1024, "small enough to load on every start");
  const [header, ...lines] = text.trimEnd().split("\n");
  assert.match(header, /^# .*GeoNames \(https:\/\/www\.geonames\.org\/\), CC BY 4\.0/);
  assert.ok(lines.length > 5000, String(lines.length));
  for (const line of lines) {
    const [id, name, lat, lon, cc, , population] = line.split("\t");
    assert.match(id, /^\d+$/);
    assert.ok(name);
    assert.ok(Math.abs(Number(lat)) <= 90 && Math.abs(Number(lon)) <= 180, line);
    assert.match(cc, /^[A-Z]{2}$/);
    assert.ok(Number(population) >= 100_000, line);
  }
  const koln = lines.find((line) => line.split("\t")[1] === "Köln").split("\t");
  assert.ok(koln[7].split("|").includes("Cologne"));
  const readme = await readFile(path.join(pluginDir, "README.md"), "utf8");
  assert.match(readme, /GeoNames/);
});

const withCities = async (work) => {
  await slot.init({ template, apiBase: API_BASE, fetch: (url, opts) => upstream.fetch(url, opts), readFile: readAnyFile });
  try {
    assert.ok(_internals.cityCount() > 5000);
    return await work();
  } finally {
    init();
  }
};

test("big cities are found in the built-in list without any geocoder request", async () => {
  reset();
  await withCities(async () => {
    const { html } = await run("new york to philadelphia");
    assert.equal(heading(html), "New York, United States → Philadelphia, Pennsylvania, United States");
    assert.equal(callsTo("photon.komoot.io").length + callsTo("nominatim.openstreetmap.org").length, 0);
    assert.ok(callsTo("routing.openstreetmap.de").length > 0, "routes still come from the router");
    assert.match(html, /Places: <a href="https:\/\/www\.geonames\.org\/"[^>]*>GeoNames<\/a>/);
    // The name is shown as typed, in any of the list's languages, and the country in the visitor's.
    const cologne = await run("cologne to bonn", { locale: "de-DE" });
    assert.match(heading(cologne.html), /^Cologne, Nordrhein-Westfalen|^Cologne, North Rhine-Westphalia, Deutschland/);
    const koln = await run("köln to bonn");
    assert.match(heading(koln.html), /^Köln, North Rhine-Westphalia, Germany → Bonn/);
  });
});

test("the built-in list prefers bigger and nearer cities, and qualifiers narrow it", async () => {
  reset();
  await withCities(async () => {
    const pair = async (query) => heading((await run(query)).html);
    assert.match(await pair("springfield to chicago"), /^Springfield, Illinois/);
    assert.match(await pair("london to paris"), /^London, England, United Kingdom → Paris, Île-de-France, France$/);
    assert.match(await pair("london to toronto"), /^London, Ontario, Canada/);
    assert.match(await pair("springfield, massachusetts to boston"), /^Springfield, Massachusetts/);
    assert.match(await pair("portland, oregon to seattle"), /^Portland, Oregon/);
  });
});

test("places the list doesn't have still go to the geocoder, and the credit names both", async () => {
  reset();
  await withCities(async () => {
    const { html } = await run("manhattan to boston");
    // Both are in the list.
    assert.equal(callsTo("photon.komoot.io").length, 0);
    assert.match(heading(html), /^Manhattan, New York/);
    reset();
    upstream = service({
      answer: (url) => {
        if (!url.includes("photon.komoot.io")) return undefined;
        return json({
          status: 200,
          body: { features: [{ geometry: { coordinates: [-75.0, 40.1] }, properties: { osm_id: 9, osm_type: "N", osm_key: "place", osm_value: "town", type: "city", name: "Smallville", state: "Pennsylvania", country: "United States", countrycode: "US" } }] },
        });
      },
    });
    const mixed = await run("new york to smallville");
    assert.deepEqual(callsTo("photon.komoot.io").map((call) => new URL(call.url).searchParams.get("q")), ["smallville"]);
    assert.match(mixed.html, /Places: <a href="https:\/\/www\.geonames\.org\/"[^>]*>GeoNames<\/a>, <a href="https:\/\/photon\.komoot\.io\/"[^>]*>Photon<\/a>/);
  });
});

test("Nominatim can be chosen, and it is asked for settlements with all their names", async () => {
  reset();
  configure({ geocoder: "nominatim" });
  const { html } = await run("new york to philadelphia");
  assert.equal(attr(html, "data-nav-from"), "New York");
  assert.equal(attr(html, "data-nav-to"), "Philadelphia");
  assert.match(text(html), /Places: Nominatim/);
  const calls = callsTo("nominatim.openstreetmap.org");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const url = new URL(call.url);
    assert.equal(url.pathname, "/search");
    assert.equal(url.searchParams.get("format"), "jsonv2");
    assert.equal(url.searchParams.get("featureType"), "settlement");
    assert.equal(url.searchParams.get("namedetails"), "1");
    assert.equal(url.searchParams.get("accept-language"), "en-US");
    assert.equal(call.headers["User-Agent"], _internals.userAgent);
  }
  // The public server allows one request per second.
  assert.ok(Math.abs(calls[1].at - calls[0].at) >= 1000);
});

test("when the public Photon server is down, places come from Nominatim for a while", async () => {
  reset();
  upstream = service({
    answer: (url) => {
      if (url.includes("photon.komoot.io")) throw new Error("connection refused");
      if (url.includes("nominatim.openstreetmap.org")) return json(fixtures[url] ?? fixtures[Object.keys(fixtures).find((k) => k.includes("nominatim") && new URL(k).searchParams.get("q") === new URL(url).searchParams.get("q"))]);
      return undefined;
    },
  });
  const { html } = await run("new york to philadelphia");
  assert.equal(attr(html, "data-nav-from"), "New York");
  assert.match(html, /Places: <a href="https:\/\/nominatim\.org\/"[^>]*>Nominatim<\/a>/);
  const photonCalls = callsTo("photon.komoot.io").length;
  assert.ok(photonCalls >= 1);
  assert.ok(callsTo("nominatim.openstreetmap.org").length >= 2);
  // Photon is left alone for a few minutes.
  _internals.clearCaches();
  const photonDown = photonCalls;
  await run("directions from new york to philadelphia");
  assert.ok(callsTo("photon.komoot.io").length >= photonDown);
  // An admin's own geocoder never falls back to a public one.
  reset();
  configure({ geocoderUrl: "https://photon.example.test" });
  upstream = service({ fail: true });
  assert.equal((await run("new york to philadelphia")).html, "");
  assert.equal(callsTo("nominatim.openstreetmap.org").length, 0);
});

test("Nominatim results match on any of their names", () => {
  const candidates = _internals.nominatimCandidates([
    {
      osm_type: "relation",
      osm_id: 1,
      lat: "50.94",
      lon: "6.96",
      addresstype: "city",
      name: "Cologne",
      namedetails: { name: "Köln", "name:en": "Cologne" },
      address: { city: "Cologne", state: "North Rhine-Westphalia", country: "Germany", country_code: "de" },
    },
    { osm_type: "node", osm_id: 2, lat: "x", lon: "6", addresstype: "city", name: "Broken" },
  ]);
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0].names, ["Cologne", "Köln", "Cologne"]);
  assert.equal(candidates[0].cc, "DE");
  assert.equal(candidates[0].settlement, true);
});

test("budgets stop lookups once spent", async () => {
  reset();
  _internals.budgets.geocode.limit = 0;
  try {
    assert.equal((await run("new york to philadelphia")).html, "");
    assert.equal(upstream.calls.length, 0);
  } finally {
    _internals.budgets.geocode.limit = _internals.limits.budgets.geocode;
  }
  reset();
  _internals.budgets.route.limit = 0;
  try {
    const { html } = await run("new york to philadelphia");
    assert.match(text(html), /Travel times are unavailable right now/);
    assert.equal(callsTo("routing.openstreetmap.de").length, 0);
  } finally {
    _internals.budgets.route.limit = _internals.limits.budgets.route;
  }
});

// ---------------------------------------------------------------- routing

test("routes are asked for all three modes, longitude first, one per second", async () => {
  reset();
  const { html } = await run("new york to philadelphia");
  const calls = callsTo("routing.openstreetmap.de");
  assert.deepEqual(
    calls.map((call) => new URL(call.url).pathname.split("/")[1]),
    ["routed-car", "routed-bike", "routed-foot"],
  );
  for (const call of calls) {
    const url = new URL(call.url);
    assert.match(url.pathname, /\/route\/v1\/driving\/-74\.\d+,40\.\d+;-75\.\d+,39\.\d+$/);
    assert.equal(url.searchParams.get("geometries"), "polyline6");
    assert.equal(url.searchParams.get("overview"), "simplified");
    assert.equal(call.headers["User-Agent"], _internals.userAgent);
  }
  assert.ok(calls[1].at - calls[0].at >= 1000 && calls[2].at - calls[1].at >= 1000);
  assert.equal(field(html, "car", "duration"), "2 hr 6 min");
  assert.equal(field(html, "car", "distance"), "95 mi");
  assert.equal(field(html, "bike", "duration"), "8 hr 44 min");
  assert.equal(field(html, "foot", "duration"), "1 day 7 hr");
  assert.ok(attr(html, "data-nav-geom-car").length > 20);
});

test("a mode named in the query is asked first and selected", async () => {
  reset();
  upstream = service({
    answer: (url) => {
      const swapped = url.replace(/driving\/([^;]+);([^?]+)\?/, "driving/$2;$1?");
      return fixtures[swapped] ? json(fixtures[swapped]) : undefined;
    },
  });
  const walking = await run("new york to philadelphia walking");
  assert.equal(attr(walking.html, "data-nav-mode"), "foot");
  assert.equal(new URL(callsTo("routing.openstreetmap.de")[0].url).pathname.split("/")[1], "routed-foot");
  assert.match(walking.html, /data-nav-mode-btn="foot" aria-pressed="true"/);
  assert.match(walking.html, /engine=fossgis_osrm_foot/);
});

test("the mode named in the query is selected, and car, or a flight without roads, otherwise", async () => {
  reset();
  let { html } = await run("bike new york to philadelphia");
  assert.match(html, /data-nav-mode-btn="bike" aria-pressed="true"/);
  assert.match(html, /data-nav-mode-btn="car" aria-pressed="false"/);
  assert.equal(attr(html, "data-nav-mode"), "bike");
  assert.match(html, /engine=fossgis_osrm_bike/);
  ({ html } = await run("fly new york to philadelphia"));
  assert.match(html, /data-nav-mode-btn="plane" aria-pressed="true"/);
  assert.equal(attr(html, "data-nav-mode"), "plane");
  ({ html } = await run("new york to philadelphia"));
  assert.match(html, /data-nav-mode-btn="car" aria-pressed="true"/);
  ({ html } = await run("london to new york"));
  assert.match(html, /data-nav-mode-btn="plane" aria-pressed="true"/);
});

test("routes that take a ferry say so; there is no bus or train data to show", async () => {
  reset();
  upstream = service({
    answer: (url) => {
      if (!url.includes("routed-car")) return undefined;
      const key = Object.keys(fixtures).find((k) => k === url);
      const body = structuredClone(fixtures[key].body);
      body.routes[0].legs = [{ steps: [{ mode: "driving" }, { mode: "ferry" }, { mode: "driving" }] }];
      return json({ status: 200, body });
    },
  });
  const { html } = await run("new york to philadelphia");
  assert.ok(callsTo("routing.openstreetmap.de").every((call) => new URL(call.url).searchParams.get("steps") === "true"));
  const car = html.slice(html.indexOf('data-nav-mode-btn="car"'), html.indexOf('data-nav-mode-btn="bike"'));
  assert.match(car, /<span class="nav-mode-ferry" data-nav-ferry title="Includes a ferry"><i class="fas fa-ship" aria-hidden="true"><\/i><span class="nav-sr">Includes a ferry<\/span><\/span>/);
  assert.doesNotMatch(html.slice(html.indexOf('data-nav-mode-btn="bike"')), /data-nav-ferry/);
  assert.doesNotMatch(html, /data-nav-mode-btn="(?:bus|train|ferry)"/);
});

test("a router without {profile} gives driving only", async () => {
  reset();
  configure({ routerUrl: "https://osrm.example.test/route/v1/driving" });
  upstream = service({
    answer: (url) => {
      if (!url.startsWith("https://osrm.example.test/")) return undefined;
      const key = Object.keys(fixtures).find((k) => k.includes("routed-car") && k.endsWith(url.split("/driving/")[1]));
      return key ? json(fixtures[key]) : undefined;
    },
  });
  const { html } = await run("new york to philadelphia");
  assert.equal(upstream.calls.filter((call) => call.url.startsWith("https://osrm.example.test/")).length, 1);
  assert.match(html, /data-nav-mode-btn="car"/);
  assert.doesNotMatch(html, /data-nav-mode-btn="bike"/);
  assert.match(text(html), /Routing: OSRM/);
});

test("without a road route, a direct flight is estimated and drawn", async () => {
  reset();
  const islands = await run("honolulu to los angeles");
  assert.match(text(islands.html), /No road route found\. The flight time is an estimate for a direct flight\./);
  assert.match(islands.html, /data-nav-mode-btn="plane" aria-pressed="true"/);
  assert.match(islands.html, /<i class="fas fa-plane nav-mode-icon"/);
  assert.doesNotMatch(islands.html, /data-nav-mode-btn="car"/);
  assert.equal(field(islands.html, "plane", "distance"), "2,560 mi");
  assert.equal(field(islands.html, "plane", "duration"), "5 hr 39 min");
  assert.equal(attr(islands.html, "data-nav-mode"), "plane");
  const arc = _internals.decodePolyline(attr(islands.html, "data-nav-geom-plane"));
  assert.equal(arc.length, 65);
  assert.deepEqual(arc[0].map((n) => n.toFixed(2)), attr(islands.html, "data-nav-from-ll").split(",").map((n) => Number(n).toFixed(2)));
  assert.deepEqual(arc.at(-1).map((n) => n.toFixed(2)), attr(islands.html, "data-nav-to-ll").split(",").map((n) => Number(n).toFixed(2)));
  // OpenStreetMap has no flights, so the link keeps the driving engine.
  assert.equal(new URL(attr(islands.html, "href")).searchParams.get("engine"), "fossgis_osrm_car");
  // OSRM snapped New York to Portugal here, which counts as no road route too.
  reset();
  const ocean = await run("london to new york");
  assert.equal(field(ocean.html, "plane", "distance"), "3,461 mi");
  assert.equal(field(ocean.html, "plane", "duration"), "7 hr 28 min");
  assert.ok(attr(ocean.html, "data-nav-tiles"));
  const nojs = await run("london to new york", { nojs: true });
  assert.match(nojs.html, /data-nav-mode-row="plane"/);
  assert.doesNotMatch(nojs.html, /data-nav-tiles/);
});

test("a flight across the date line keeps the arc and its end in one view", async () => {
  reset();
  const place = (name, lon, lat, cc) => ({
    geometry: { coordinates: [lon, lat] },
    properties: { osm_id: Math.round(Math.abs(lon) * 100), osm_type: "R", osm_key: "place", osm_value: "city", type: "city", name, countrycode: cc },
  });
  upstream = service({
    answer: (url) => {
      if (url.includes("photon.komoot.io")) {
        const q = new URL(url).searchParams.get("q");
        return json({ status: 200, body: { features: [q === "tokyo" ? place("Tokyo", 139.69, 35.68, "JP") : place("Los Angeles", -118.24, 34.05, "US")] } });
      }
      if (url.includes("routing.openstreetmap.de")) return json({ status: 400, body: { code: "NoRoute" } });
      return undefined;
    },
  });
  const { html } = await run("tokyo to los angeles");
  assert.equal(field(html, "plane", "distance"), "5,478 mi");
  const toLon = Number(attr(html, "data-nav-to-ll").split(",")[1]);
  assert.ok(Math.abs(toLon - (360 - 118.24)) < 1e-3, String(toLon));
  const [zMin, , x0, x1] = attr(html, "data-nav-scope").split(",").map(Number);
  assert.ok(_internals.tileToLon(x0, zMin) < 139.69 && _internals.tileToLon(x1 + 1, zMin) > toLon);
});

test("a short trip without a road route only gets the straight-line distance", async () => {
  reset();
  const place = (name, lon) => ({
    geometry: { coordinates: [lon, 47.5] },
    properties: { osm_id: Math.round(lon * 100), osm_type: "N", osm_key: "place", osm_value: "town", type: "city", name, state: "Lake", country: "Somewhere", countrycode: "XX" },
  });
  upstream = service({
    answer: (url) => {
      if (url.includes("photon.komoot.io")) {
        const q = new URL(url).searchParams.get("q");
        return json({ status: 200, body: { features: [place(q === "northport" ? "Northport" : "Southport", q === "northport" ? 9.5 : 9.8)] } });
      }
      if (url.includes("routing.openstreetmap.de")) return json({ status: 400, body: { code: "NoRoute", message: "Impossible route" } });
      return undefined;
    },
  });
  const { html } = await run("northport to southport");
  assert.match(text(html), /No road route found\. Straight-line distance: 14 mi\./);
  assert.doesNotMatch(html, /data-nav-mode-btn|data-nav-tiles/);
});

test("great-circle arcs stay continuous across the antimeridian", () => {
  const arc = _internals.greatCircle({ lat: 35.68, lon: 139.69 }, { lat: 61.22, lon: -149.9 });
  assert.equal(arc.length, 65);
  for (let i = 1; i < arc.length; i += 1) assert.ok(Math.abs(arc[i][1] - arc[i - 1][1]) < 20, `${arc[i - 1]} → ${arc[i]}`);
  assert.ok(arc.at(-1)[1] > 180, "runs on past 180 instead of jumping to -150");
  assert.deepEqual(_internals.decodePolyline(_internals.encodePolyline(arc)), arc);
  // The tile area covers the arc, whose longitudes run from 139 to 210.
  const scope = _internals.scope(arc);
  const lons = arc.map((p) => p[1]);
  assert.ok(_internals.tileToLon(scope.x0, scope.zMin) <= Math.min(...lons));
  assert.ok(_internals.tileToLon(scope.x1 + 1, scope.zMin) >= Math.max(...lons));
  const middle = Math.floor((scope.y0 + scope.y1) / 2);
  const column = (lon) => (((Math.floor(((lon + 180) / 360) * 2 ** scope.zMin)) % 2 ** scope.zMin) + 2 ** scope.zMin) % 2 ** scope.zMin;
  for (const lon of lons) assert.ok(_internals.inScope(scope, scope.zMin, column(lon), middle), String(lon));
  // A route around half the world gets one world's width, centred on it.
  const wide = _internals.scope(_internals.greatCircle({ lat: 35.68, lon: 139.69 }, { lat: 34.05, lon: -118.24 }));
  const west = _internals.tileToLon(wide.x0, wide.zMin);
  const east = _internals.tileToLon(wide.x1 + 1, wide.zMin);
  assert.ok(Math.abs(east - west - 360) < 1e-9);
  assert.ok(west < 139.69 && east > 241.76, `${west}..${east}`);
  const flight = _internals.flight({ lat: 51.5, lon: -0.13 }, { lat: 40.71, lon: -74.01 });
  assert.ok(Math.abs(flight.duration - (flight.distance / 1000 / 800) * 3600 - 1800) < 1e-6);
});

test("broken or huge geometry falls back to a straight line on the map", async () => {
  reset();
  const patch = (geometry) =>
    service({
      answer: (url) => {
        const entry = fixtures[url];
        if (!entry || !url.includes("routed-car")) return undefined;
        const body = structuredClone(entry.body);
        body.routes[0].geometry = geometry;
        return json({ status: 200, body });
      },
    });
  upstream = patch("abc def");
  let { html } = await run("new york to philadelphia");
  assert.equal(attr(html, "data-nav-geom-car"), "");
  assert.equal(field(html, "car", "duration"), "2 hr 6 min");
  reset();
  upstream = patch("?".repeat(_internals.limits.maxGeometry + 1));
  ({ html } = await run("new york to philadelphia"));
  assert.equal(attr(html, "data-nav-geom-car"), "");
});

test("slow modes don't hold up the panel, and finish in the background into the cache", async () => {
  reset();
  _internals.resetClock();
  _internals.setBudget(1500);
  const failures = [];
  const onRejection = (error) => failures.push(error);
  process.on("unhandledRejection", onRejection);
  const pending = [];
  configure({ routerUrl: "https://routing.example.test/routed-{profile}/route/v1/driving" });
  upstream = service({
    answer: (url, init) => {
      const original = url.replace("https://routing.example.test/", "https://routing.openstreetmap.de/");
      if (original === url) return undefined;
      if (url.includes("routed-car")) return json(fixtures[original]);
      return new Promise((resolve, reject) => {
        const late = setTimeout(() => (url.includes("routed-foot") ? reject(new Error("late failure")) : resolve(json(fixtures[original]))), 2000);
        pending.push(late);
        init.signal?.addEventListener?.("abort", () => {
          clearTimeout(late);
          reject(new Error("aborted"));
        });
      });
    },
  });
  try {
    const started = Date.now();
    const { html } = await run("new york to philadelphia");
    assert.ok(Date.now() - started < 1900, `${Date.now() - started} ms`);
    assert.equal(field(html, "car", "duration"), "2 hr 6 min");
    assert.equal(field(html, "bike", "duration"), "—");
    assert.match(html, /data-nav-mode-btn="bike" aria-pressed="false" disabled/);
    await new Promise((resolve) => setTimeout(resolve, 800));
    await flush();
    const before = upstream.calls.length;
    const again = await run("new york to philadelphia");
    assert.equal(field(again.html, "bike", "duration"), "8 hr 44 min");
    assert.equal(field(again.html, "foot", "duration"), "—");
    // Only the failed foot route is asked again.
    assert.equal(upstream.calls.length - before, 1);
    await new Promise((resolve) => setTimeout(resolve, 700));
    await flush();
    assert.deepEqual(failures, []);
  } finally {
    process.off("unhandledRejection", onRejection);
    pending.forEach(clearTimeout);
    reset();
  }
});

test("the one-request-per-second gate is bounded and respects deadlines", async () => {
  reset();
  const sleeps = [];
  _internals.setClock({ now: () => clockNow, sleep: () => new Promise((resolve) => sleeps.push(resolve)) });
  const host = "routing.openstreetmap.de";
  const far = clockNow + 3_600_000;
  const results = [];
  const first = await _internals.gate(host, far);
  assert.equal(first, true);
  const waiting = [];
  for (let i = 0; i < _internals.limits.gateQueue; i += 1) waiting.push(_internals.gate(host, far).then((ok) => results.push(ok)));
  await flush();
  assert.equal(await _internals.gate(host, far), false, "a full queue refuses");
  assert.equal(await _internals.gate("photon.komoot.io", far), true, "ungated hosts pass");
  assert.equal(await _internals.gate("other.example.test", clockNow + 1), true);
  sleeps.forEach((resolve) => resolve());
  await Promise.all(waiting);
  assert.equal(results.length, _internals.limits.gateQueue);
  assert.ok(results.every(Boolean));

  reset();
  assert.equal(await _internals.gate("nominatim.openstreetmap.org", clockNow + 1500), true);
  assert.equal(await _internals.gate("nominatim.openstreetmap.org", clockNow + 1500), false, "the next turn comes too late");
  assert.equal(await _internals.gate("nominatim.openstreetmap.org", clockNow + 5000), true, "a refused turn is not taken");
});

test("routes are cached per place pair", async () => {
  reset();
  await run("new york to philadelphia");
  await run("directions from new york to philadelphia");
  assert.equal(callsTo("routing.openstreetmap.de").length, 3);
});

// ---------------------------------------------------------------- rendering

test("the panel shows both places, their region, three modes and a link to OpenStreetMap", async () => {
  reset();
  const { title, html } = await run("new york to philadelphia");
  // No heading: the panel gives times and a map, not turn-by-turn directions.
  assert.equal(title, "");
  // One line, with each place in full; no second line repeating the regions.
  assert.equal(heading(html), "New York, United States → Philadelphia, Pennsylvania, United States");
  // Phones hide the region part, leaving "New York → Philadelphia".
  assert.match(html, /data-nav-place="from">New York<span class="nav-place-detail">, United States<\/span><\/span>/);
  assert.match(html, /data-nav-place="to">Philadelphia<span class="nav-place-detail">, Pennsylvania, United States<\/span><\/span>/);
  const css = await readFile(path.join(pluginDir, "style.css"), "utf8");
  const phone = css.slice(css.indexOf("@media (max-width: 480px)"));
  assert.match(phone, /\.nav-place-detail \{\s*display: none;/);
  assert.doesNotMatch(html, /nav-regions/);
  for (const mode of ["car", "bike", "foot", "plane"]) assert.match(html, new RegExp(`data-nav-mode-btn="${mode}"`));
  assert.match(html, /data-nav-mode-btn="plane" aria-pressed="false" title="Estimated time for a direct flight, not a timetable\."/);
  assert.equal(field(html, "plane", "duration"), "40 min");
  assert.doesNotMatch(text(html), /No road route found/);
  assert.match(html, /data-nav-mode-btn="car" aria-pressed="true"/);
  assert.match(html, /<i class="fas fa-car nav-mode-icon" aria-hidden="true"><\/i>/);
  assert.match(html, /fa-bicycle/);
  assert.match(html, /fa-walking/);
  const open = new URL(attr(html, "href"));
  assert.equal(open.origin, "https://www.openstreetmap.org");
  assert.equal(open.pathname, "/directions");
  assert.equal(open.searchParams.get("engine"), "fossgis_osrm_car");
  assert.match(open.searchParams.get("route"), /^40\.\d{5},-74\.\d{5};39\.\d{5},-75\.\d{5}$/);
  const words = text(html);
  assert.match(words, /© OpenStreetMap contributors/);
  assert.match(words, /Fix the map/);
  assert.match(words, /Routing: FOSSGIS OSRM/);
  assert.match(words, /Places: Photon/);
  assert.doesNotMatch(html, /\{\{|navigation\./);
  // The services are credited with links to their sites.
  assert.match(html, /Routing: <a href="https:\/\/routing\.openstreetmap\.de\/about\.html" target="_blank" rel="noopener noreferrer">FOSSGIS OSRM<\/a>/);
  assert.match(html, /Places: <a href="https:\/\/photon\.komoot\.io\/" target="_blank" rel="noopener noreferrer">Photon<\/a>/);
  // The OpenStreetMap link says it opens a new tab, with an icon and for screen readers.
  assert.match(html, /data-nav-open>Open in OpenStreetMap<i class="fas fa-external-link-alt nav-open-icon" aria-hidden="true"><\/i><span class="nav-sr">Opens in a new tab<\/span><\/a>/);
});

test("credits link to the chosen geocoder and router, in every language", async () => {
  reset();
  configure({ geocoder: "nominatim" });
  let { html } = await run("new york to philadelphia");
  assert.match(html, /Places: <a href="https:\/\/nominatim\.org\/"[^>]*>Nominatim<\/a>/);
  reset();
  ({ html } = await run("new york to philadelphia", { locale: "fr-FR" }));
  assert.match(html, /Itinéraire : <a href="https:\/\/routing\.openstreetmap\.de\/about\.html"[^>]*>FOSSGIS OSRM<\/a>/);
  configure({ routerUrl: "https://osrm.example.test/route/v1/driving" });
  ({ html } = await run("new york to philadelphia"));
  assert.match(html, /Routing: <a href="https:\/\/project-osrm\.org\/"[^>]*>OSRM<\/a>/);
  configure();
});

test("the panel paints a skeleton at once and the route returns the finished card", async () => {
  reset();
  _internals.setPeek(0);
  const releases = [];
  upstream = service({
    answer: (url) =>
      url.includes("photon.komoot.io") ? new Promise((resolve) => releases.push(() => resolve(json(fixtures[url])))) : undefined,
  });
  const skeleton = await run("new york to philadelphia");
  assert.equal(skeleton.title, "");
  assert.match(skeleton.html, /class="nav-card nav-skeleton" data-nav-card data-nav-src="[^"]+" aria-busy="true"/);
  assert.match(skeleton.html, /<span class="nav-sr">Loading directions…<\/span>/);
  assert.doesNotMatch(skeleton.html, /data-nav-tiles|nav-mode-time/);
  const src = new URL(attr(skeleton.html, "data-nav-src"), "http://localhost");
  assert.equal(src.pathname, `${API_BASE}/panel`);
  assert.equal(src.searchParams.get("q"), "new york to philadelphia");
  assert.equal(src.searchParams.get("l"), "en-US");
  const panelRoute = routes.find((route) => route.path === "/panel");
  const answer = panelRoute.handler(new Request(src));
  await flush();
  releases.forEach((release) => release());
  const response = await answer;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  const card = await response.text();
  assert.equal(heading(card), "New York, United States → Philadelphia, Pennsylvania, United States");
  assert.match(card, /data-nav-tiles=/);
  // The route waited on the work the slot started instead of looking the places up again.
  assert.equal(callsTo("photon.komoot.io").length, 2);
  _internals.setPeek(60_000);
});

test("the panel route answers 204 for searches without a panel", async () => {
  reset();
  const panelRoute = routes.find((route) => route.path === "/panel");
  const get = (q) => panelRoute.handler(new Request(`http://localhost${API_BASE}/panel?${new URLSearchParams({ q, l: "en-US" })}`));
  assert.equal((await get("celsius to fahrenheit")).status, 204);
  assert.equal((await get("x".repeat(500))).status, 204);
  assert.equal((await get("mobile to desktop")).status, 204);
  const ok = await get("new york to philadelphia");
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /data-nav-card/);
});

test("no-JS pages and cached answers skip the skeleton", async () => {
  reset();
  _internals.setPeek(0);
  const nojs = await run("new york to philadelphia", { nojs: true });
  assert.match(nojs.html, /data-nav-mode-row="car"/);
  assert.doesNotMatch(nojs.html, /nav-skeleton/);
  _internals.setPeek(100);
  const cached = await run("new york to philadelphia");
  assert.match(cached.html, /data-nav-tiles=/);
  _internals.setPeek(60_000);
});

test("the map card carries everything script.js needs", async () => {
  reset();
  const { html } = await run("new york to philadelphia");
  assert.match(html, /data-nav-map /);
  assert.match(html, /data-nav-failed="Map unavailable"/);
  assert.match(text(html), /Loading map…/);
  assert.match(attr(html, "data-nav-from-ll"), /^40\.\d{6},-74\.\d{6}$/);
  assert.match(attr(html, "data-nav-to-ll"), /^39\.\d{6},-75\.\d{6}$/);
  for (const mode of ["car", "bike", "foot"]) assert.ok(attr(html, `data-nav-geom-${mode}`).length > 20, mode);
  assert.equal(attr(html, "data-nav-leaflet-js"), `${API_BASE}/leaflet.js?v=1.9.4`);
  assert.equal(attr(html, "data-nav-leaflet-css"), `${API_BASE}/leaflet.css?v=1.9.4`);
  const tiles = attr(html, "data-nav-tiles");
  assert.ok(tiles.startsWith(`${API_BASE}/tile?z={z}&x={x}&y={y}&k=`), tiles);
  const scope = attr(html, "data-nav-scope").split(",").map(Number);
  assert.equal(scope.length, 6);
  assert.ok(scope.every(Number.isInteger));
  assert.equal(scope[1] - scope[0], 4);
});

test("units follow the visitor's country, the setting and the query", async () => {
  reset();
  let { html } = await run("new york to philadelphia");
  assert.equal(field(html, "car", "distance"), "95 mi");
  ({ html } = await run("new york to philadelphia", { locale: "en-GB" }));
  assert.equal(field(html, "car", "distance"), "95 mi");
  ({ html } = await run("new york to philadelphia", { locale: "de-DE" }));
  assert.equal(field(html, "car", "distance"), "152 km");
  assert.equal(field(html, "car", "duration"), "2 Std. 6 Min.");
  // Countries that drive in miles get miles, whatever the language; a bare language means its usual country.
  for (const [locale, distance] of [
    ["en", "95 mi"],
    ["en-IN", "152 km"],
    ["fr-CA", "152 km"],
    ["es-MX", "152 km"],
    ["de", "152 km"],
  ]) {
    ({ html } = await run("new york to philadelphia", { locale }));
    assert.equal(field(html, "car", "distance").replace(/\s/g, " "), distance, locale);
  }
  // The skeleton's own request carries the locale too.
  _internals.setPeek(0);
  const skeleton = await run("new york to philadelphia", { locale: "de-DE" });
  _internals.setPeek(60_000);
  const panel = await routes.find((route) => route.path === "/panel").handler(new Request(new URL(attr(skeleton.html, "data-nav-src"), "http://localhost")));
  assert.equal(field(await panel.text(), "car", "distance"), "152 km");
  ({ html } = await run("new york to philadelphia in km"));
  assert.equal(field(html, "car", "distance"), "152 km");
  configure({ units: "metric" });
  ({ html } = await run("new york to philadelphia"));
  assert.equal(field(html, "car", "distance"), "152 km");
  ({ html } = await run("new york to philadelphia in miles"));
  assert.equal(field(html, "car", "distance"), "95 mi");
  configure();
});

test("durations and distances read naturally", () => {
  const d = (s, locale = "en-US") => _internals.formatDuration(s, locale);
  assert.equal(d(3815), "1 hr 4 min");
  assert.equal(d(3600), "1 hr");
  assert.equal(d(20), "1 min");
  assert.equal(d(1700), "28 min");
  assert.equal(d(2 * 86400 + 3 * 3600 + 60), "2 days 3 hr");
  assert.equal(d(86400), "1 day");
  const m = (metres, units, locale = "en-US") => _internals.formatDistance(metres, units, locale);
  assert.equal(m(81863.9, "metric"), "82 km");
  assert.equal(m(5432, "metric"), "5.4 km");
  assert.equal(m(432, "metric"), "430 m");
  assert.equal(m(81863.9, "imperial"), "51 mi");
  assert.equal(m(5432, "imperial"), "3.4 mi");
  assert.equal(m(100, "imperial"), "330 ft");
  assert.equal(m(1_234_567, "metric", "de-DE"), "1.235 km");
});

test("no-JS pages get the figures and the link without map or buttons", async () => {
  reset();
  const { html } = await run("new york to philadelphia", { nojs: true });
  assert.doesNotMatch(html, /<button|data-nav-map|data-nav-tiles|data-nav-leaflet|data-nav-geom/);
  assert.match(html, /<dl class="nav-modes nav-modes-static"/);
  assert.equal(field(html, "car", "duration"), "2 hr 6 min");
  assert.match(html, /data-nav-mode-row="plane"/);
  assert.match(html, /data-nav-open/);
});

test("the map can be turned off", async () => {
  reset();
  configure({ showMap: "false" });
  const { html } = await run("new york to philadelphia");
  assert.doesNotMatch(html, /<button|data-nav-map|data-nav-tiles/);
  assert.match(html, /data-nav-mode-row="bike"/);
});

test("without a plugin route base there is no map", async () => {
  reset();
  init({ apiBase: "" });
  try {
    const { html } = await run("new york to philadelphia");
    assert.ok(html);
    assert.doesNotMatch(html, /data-nav-map|data-nav-tiles/);
  } finally {
    init();
  }
});

test("everything interpolated into the panel is escaped", async () => {
  reset();
  const original = slot.t;
  slot.t = () => '<b>"{{ t:x }}"</b>';
  configure({ tileAttribution: '<img src=x onerror="alert(1)">{{ t:y }}' });
  try {
    const { html } = await run("new york to philadelphia");
    assert.ok(html);
    assert.doesNotMatch(html, /<b>|<img|\{\{/);
    assert.match(html, /&lt;b&gt;&quot;&#123;&#123; t:x }}&quot;&lt;\/b&gt;/);
  } finally {
    slot.t = original;
    configure();
  }
  upstream = service({
    answer: (url) => {
      if (!url.includes("photon.komoot.io")) return undefined;
      const q = new URL(url).searchParams.get("q");
      return json({
        status: 200,
        body: {
          features: [
            {
              geometry: { coordinates: q === "new york" ? [-74.0, 40.71] : [-75.16, 39.95] },
              properties: { osm_id: 1, osm_type: "N", osm_value: "city", type: "city", name: q === "new york" ? "New York" : "Philadelphia", state: '"><script>{{', countrycode: "US" },
            },
          ],
        },
      });
    },
  });
  const { html } = await run("new york to philadelphia");
  assert.doesNotMatch(html, /<script|\{\{/);
});

test("route links include degoog's base path", async () => {
  reset();
  process.env.DEGOOG_BASE_URL = "https://search.example.com/degoog/";
  try {
    const { html } = await run("new york to philadelphia");
    assert.ok(attr(html, "data-nav-tiles").startsWith(`/degoog${API_BASE}/tile?`));
    assert.equal(attr(html, "data-nav-leaflet-js"), `/degoog${API_BASE}/leaflet.js?v=1.9.4`);
  } finally {
    delete process.env.DEGOOG_BASE_URL;
  }
});

test("both renders of a search within the hour share one tile address", async () => {
  reset();
  const a = await run("new york to philadelphia", { now: NOW });
  const b = await run("new york to philadelphia", { now: NOW + 40 * 60 * 1000 });
  assert.equal(attr(a.html, "data-nav-tiles"), attr(b.html, "data-nav-tiles"));
  const c = await run("new york to philadelphia", { now: NOW + 70 * 60 * 1000 });
  assert.notEqual(attr(a.html, "data-nav-tiles"), attr(c.html, "data-nav-tiles"));
});

// ---------------------------------------------------------------- tile route and assets

const tileRoute = routes.find((route) => route.path === "/tile");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3]);
const tileAnswer = (overrides = {}) => (url) =>
  url.startsWith("https://tile.openstreetmap.org/")
    ? new Response(overrides.body ?? PNG, {
        status: overrides.status ?? 200,
        headers: { "content-type": overrides.type ?? "image/png", "cache-control": "max-age=86400" },
      })
    : undefined;

const panelTiles = async (now = clockNow) => {
  const { html } = await run("new york to philadelphia", { now });
  const tiles = attr(html, "data-nav-tiles");
  const [zMin, zMax, x0, x1, y0, y1] = attr(html, "data-nav-scope").split(",").map(Number);
  const token = new URL(tiles, "http://x").searchParams.get("k");
  return { token, scope: { zMin, zMax, x0, x1, y0, y1 } };
};

const getTile = (params) => tileRoute.handler(new Request(`http://localhost${API_BASE}/tile?${new URLSearchParams(params)}`));

test("the tile route serves tiles inside the panel's area through the server", async () => {
  reset();
  const { token, scope } = await panelTiles();
  upstream = service({ answer: tileAnswer() });
  const x = Math.floor((scope.x0 + scope.x1) / 2);
  const y = Math.floor((scope.y0 + scope.y1) / 2);
  const response = await getTile({ z: scope.zMin, x, y, k: token });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("cache-control"), "public, max-age=604800");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), PNG);
  assert.equal(upstream.calls.length, 1);
  assert.equal(upstream.calls[0].url, `https://tile.openstreetmap.org/${scope.zMin}/${x}/${y}.png`);
  assert.equal(upstream.calls[0].headers["User-Agent"], _internals.userAgent);
  assert.equal(upstream.calls[0].headers.Referer, undefined);
  const zoomed = await getTile({ z: scope.zMin + 2, x: x * 4 + 1, y: y * 4 + 3, k: token });
  assert.equal(zoomed.status, 200);
  // Cached: no second download.
  await getTile({ z: scope.zMin, x, y, k: token });
  assert.equal(upstream.calls.length, 2);
});

test("the tile route refuses bad, forged, expired and out-of-area requests", async () => {
  reset();
  const { token, scope } = await panelTiles();
  upstream = service({ answer: tileAnswer() });
  const x = scope.x0 + 4;
  const y = scope.y0 + 3;
  assert.equal((await getTile({ z: "a", x, y, k: token })).status, 400);
  assert.equal((await getTile({ z: 20, x, y, k: token })).status, 400);
  assert.equal((await getTile({ z: 2, x: 4, y: 0, k: token })).status, 400);
  assert.equal((await getTile({ z: scope.zMin, x, y })).status, 403);
  const forged = token.replace(/\.(\d+)\.(\d+)\./, (m, a, b) => `.${Math.max(0, Number(a) - 3)}.${b}.`);
  assert.equal((await getTile({ z: scope.zMin, x, y, k: forged })).status, 403);
  const flipped = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
  assert.equal((await getTile({ z: scope.zMin, x, y, k: flipped })).status, 403);
  assert.equal((await getTile({ z: scope.zMin - 1, x: x >> 1, y: y >> 1, k: token })).status, 403);
  assert.equal((await getTile({ z: scope.zMax + 1, x: x << 5, y: y << 5, k: token })).status, 403);
  assert.equal((await getTile({ z: scope.zMin, x: scope.x1 + 1, y, k: token })).status, 403);
  assert.equal((await getTile({ z: scope.zMin, x, y: scope.y1 + 1, k: token })).status, 403);
  const old = await panelTiles(clockNow - 8 * 3600 * 1000);
  assert.equal((await getTile({ z: old.scope.zMin, x, y, k: old.token })).status, 403);
  assert.equal(upstream.calls.length, 0);
});

test("tile scopes wrap across the antimeridian", () => {
  const scope = { zMin: 3, zMax: 7, x0: -2, x1: 1, y0: 2, y1: 4 };
  assert.equal(_internals.inScope(scope, 3, 7, 3), true);
  assert.equal(_internals.inScope(scope, 3, 6, 3), true);
  assert.equal(_internals.inScope(scope, 3, 5, 3), false);
  assert.equal(_internals.inScope(scope, 4, 14, 6), true);
  assert.equal(_internals.inScope({ ...scope, x0: 0, x1: 7 }, 3, 5, 3), true);
  const token = _internals.issueToken(scope, clockNow);
  assert.deepEqual(_internals.checkToken(token), scope);
  const computed = _internals.scope([
    [21.3, -157.9],
    [19.7, -155.1],
  ]);
  assert.ok(computed.zMin >= 4 && computed.zMax === computed.zMin + 4);
});

test("tile errors from upstream are not passed on as images", async () => {
  reset();
  const { token, scope } = await panelTiles();
  const x = scope.x0 + 4;
  const y = scope.y0 + 3;
  upstream = service({ answer: tileAnswer({ type: "text/html", body: "<html>" }) });
  assert.equal((await getTile({ z: scope.zMin, x, y, k: token })).status, 502);
  upstream = service({ answer: tileAnswer({ body: new Uint8Array(20).fill(65) }) });
  assert.equal((await getTile({ z: scope.zMin, x, y, k: token })).status, 502);
  upstream = service({ answer: tileAnswer({ body: new Uint8Array(1024 * 1024 + 1) }) });
  assert.equal((await getTile({ z: scope.zMin, x, y, k: token })).status, 502);
  upstream = service({ answer: tileAnswer({ status: 429 }) });
  assert.equal((await getTile({ z: scope.zMin, x, y, k: token })).status, 502);
  upstream = service({ answer: tileAnswer() });
  assert.equal((await getTile({ z: scope.zMin, x, y, k: token })).status, 200);
});

test("the tile server gets the instance's Referer only for a public https address", async () => {
  reset();
  const { token, scope } = await panelTiles();
  upstream = service({ answer: tileAnswer() });
  process.env.DEGOOG_BASE_URL = "https://search.example.com/degoog/";
  try {
    await getTile({ z: scope.zMin, x: scope.x0 + 4, y: scope.y0 + 3, k: token });
    assert.equal(upstream.calls[0].headers.Referer, "https://search.example.com/");
    process.env.DEGOOG_BASE_URL = "http://10.0.0.5:8080";
    await getTile({ z: scope.zMin, x: scope.x0 + 5, y: scope.y0 + 3, k: token });
    assert.equal(upstream.calls[1].headers.Referer, undefined);
    process.env.DEGOOG_BASE_URL = "https://degoog.local";
    await getTile({ z: scope.zMin, x: scope.x0 + 6, y: scope.y0 + 3, k: token });
    assert.equal(upstream.calls[2].headers.Referer, undefined);
  } finally {
    delete process.env.DEGOOG_BASE_URL;
  }
});

test("a custom tile server gets its placeholders filled", async () => {
  reset();
  const { token, scope } = await panelTiles();
  configure({ tileUrl: "https://{s}.tiles.example.test/base/{z}/{x}/{y}{r}.png" });
  upstream = service({
    answer: (url) => (url.includes("tiles.example.test") ? new Response(PNG, { headers: { "content-type": "image/png" } }) : undefined),
  });
  await getTile({ z: scope.zMin, x: scope.x0 + 4, y: scope.y0 + 3, k: token });
  assert.equal(upstream.calls[0].url, `https://a.tiles.example.test/base/${scope.zMin}/${scope.x0 + 4}/${scope.y0 + 3}.png`);
  configure({ tileUrl: "https://tiles.example.test/no-placeholders.png" });
  assert.equal(_internals.settings().tileUrl, "https://tile.openstreetmap.org/{z}/{x}/{y}.png");
  configure();
});

test("the tile route queues downloads and answers 503 when full or out of budget", async () => {
  reset();
  const { token, scope } = await panelTiles();
  const releases = [];
  upstream = service({
    answer: (url) =>
      url.startsWith("https://tile.openstreetmap.org/")
        ? new Promise((resolve) => releases.push(() => resolve(new Response(PNG, { headers: { "content-type": "image/png" } }))))
        : undefined,
  });
  const z = scope.zMin + 2;
  const tiles = [];
  for (let i = 0; tiles.length < _internals.limits.tileConcurrency + _internals.limits.tileQueue + 1; i += 1) {
    tiles.push({ x: scope.x0 * 4 + 16 + (i % 16), y: scope.y0 * 4 + 12 + Math.floor(i / 16) });
  }
  const answers = tiles.map(({ x, y }) => getTile({ z, x, y, k: token }));
  await flush();
  const last = await answers.at(-1);
  assert.equal(last.status, 503);
  assert.equal(upstream.calls.length, _internals.limits.tileConcurrency);
  while (releases.length) {
    releases.shift()();
    await flush();
    await flush();
  }
  const statuses = await Promise.all(answers.slice(0, -1).map((p) => p.then((r) => r.status)));
  assert.ok(statuses.every((status) => status === 200));

  reset();
  const fresh = await panelTiles();
  upstream = service({ answer: tileAnswer() });
  _internals.budgets.tile.limit = 1;
  try {
    assert.equal((await getTile({ z: fresh.scope.zMin, x: fresh.scope.x0 + 4, y: fresh.scope.y0 + 3, k: fresh.token })).status, 200);
    assert.equal((await getTile({ z: fresh.scope.zMin, x: fresh.scope.x0 + 5, y: fresh.scope.y0 + 3, k: fresh.token })).status, 503);
    // Cached tiles cost nothing.
    assert.equal((await getTile({ z: fresh.scope.zMin, x: fresh.scope.x0 + 4, y: fresh.scope.y0 + 3, k: fresh.token })).status, 200);
  } finally {
    _internals.budgets.tile.limit = _internals.limits.budgets.tile;
  }
});

test("Leaflet is served from the plugin folder with long caching", async () => {
  reset();
  const js = await routes[0].handler(new Request(`http://localhost${API_BASE}/leaflet.js?v=1.9.4`));
  assert.equal(js.status, 200);
  assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.equal(js.headers.get("cache-control"), "public, max-age=604800, immutable");
  assert.match(await js.text(), /version="1\.9\.4"/);
  const css = await routes[1].handler(new Request(`http://localhost${API_BASE}/leaflet.css?v=1.9.4`));
  assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
  assert.match(await css.text(), /\.leaflet-container/);
  reset();
  pluginReadFile = async () => {
    throw new Error("missing");
  };
  assert.equal((await routes[0].handler(new Request(`http://localhost${API_BASE}/leaflet.js`))).status, 503);
});

const encodePolyline = (points) => {
  let last = [0, 0];
  let out = "";
  const encode = (value) => {
    let v = value < 0 ? ~(value << 1) : value << 1;
    while (v >= 0x20) {
      out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
      v >>= 5;
    }
    out += String.fromCharCode(v + 63);
  };
  for (const [lat, lon] of points) {
    const next = [Math.round(lat * 1e6), Math.round(lon * 1e6)];
    encode(next[0] - last[0]);
    encode(next[1] - last[1]);
    last = next;
  }
  return out;
};

test("polylines decode to the expected coordinates", () => {
  // Google's documented example, with six decimal places as OSRM sends it.
  const points = [
    [38.5, -120.2],
    [40.7, -120.95],
    [43.252, -126.453],
  ];
  assert.equal(encodePolyline(points.map(([a, b]) => [a / 10, b / 10])).length > 0, true);
  assert.deepEqual(_internals.decodePolyline(encodePolyline(points)), points);
  const far = [
    [-85, 179.999999],
    [85, -179.999999],
  ];
  assert.deepEqual(_internals.decodePolyline(encodePolyline(far)), far);
  assert.deepEqual(_internals.decodePolyline(""), []);
  assert.deepEqual(_internals.decodePolyline("_izlhA"), []);
  assert.deepEqual(_internals.decodePolyline("  "), []);
  assert.equal(_internals.tileToLon(0, 0), -180);
  assert.ok(Math.abs(_internals.tileToLat(0, 0) - 85.0511) < 1e-3);
});

// ---------------------------------------------------------------- docs

test("every README example triggers", () => {
  const section = readme.slice(readme.indexOf("## Triggers"), readme.indexOf("## Settings"));
  const rows = section.split(/\r?\n/).filter((line) => line.startsWith("| `"));
  const examples = rows.flatMap((row) => [...row.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
  assert.ok(examples.length >= 15);
  for (const query of examples) assert.equal(slot.trigger(query), true, query);
  for (const query of ["celsius to fahrenheit", "convert pdf to word", "back to the future", "london to paris train"]) {
    assert.ok(section.includes(`\`${query}\``), query);
    assert.equal(slot.trigger(query), false, query);
  }
});
