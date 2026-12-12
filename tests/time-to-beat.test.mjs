import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const pluginDir = path.resolve("plugins/time-to-beat");
const manifest = JSON.parse(await readFile("package.json", "utf8"));
const template = await readFile(path.join(pluginDir, "template.html"), "utf8");
const readme = await readFile(path.join(pluginDir, "README.md"), "utf8");
const locales = Object.fromEntries(
  await Promise.all(
    ["en", "de", "fr", "it"].map(async (lang) => [
      lang,
      JSON.parse(await readFile(path.join(pluginDir, "locales", `${lang}.json`), "utf8")),
    ]),
  ),
);

const lookup = (bank, key) =>
  key.split(".").reduce((cur, part) => (cur && typeof cur === "object" ? cur[part] : undefined), bank);

const translator = (key, vars, locale) => {
  const lang = String(locale || "en").split("-")[0];
  const value = lookup(locales[lang], key) ?? lookup(locales.en, key);
  if (typeof value !== "string") return key;
  if (!vars) return value;
  return value.replace(/\{([^}]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
};

const mod = await import(pathToFileURL(path.join(pluginDir, "index.js")).href);
const { slot, _internals } = mod;

// ---------------------------------------------------------------- fixtures

const H = 3600;
const game = (id, name, extra = {}) => ({
  id,
  name,
  slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""),
  url: `https://www.igdb.com/games/${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
  first_release_date: 1303171200,
  game_type: 0,
  cover: { id: id * 10, image_id: `co${id}` },
  ...extra,
});
const alts = (...names) => names.map((name, i) => ({ id: 900 + i, name }));

const PORTAL2 = game(72, "Portal 2", { first_release_date: 1303171200 });
const WITCHER = game(1942, "The Witcher 3: Wild Hunt", {
  first_release_date: 1431993600,
  alternative_names: alts("The Witcher III: Wild Hunt", "Wiedźmin 3: Dziki Gon"),
});
const WITCHER_GOTY = game(22439, "The Witcher 3: Wild Hunt - Game of the Year Edition", { game_type: 0 });
const BLOOD = game(12503, "The Witcher 3: Wild Hunt - Blood and Wine", { game_type: 2 });
const ARKHAM = game(5503, "Batman: Arkham Knight", { first_release_date: 1434412800 });
const GTA5 = game(1020, "Grand Theft Auto V", { alternative_names: alts("GTA V", "GTA5", "Grand Theft Auto 5") });
const GTA6 = game(1021, "Grand Theft Auto VI", { alternative_names: alts("GTA VI") });
const FF7 = game(427, "Final Fantasy VII", { alternative_names: alts("FF7") });
const DOOM93 = game(673, "Doom", { first_release_date: 755049600 });
const DOOM16 = game(7351, "Doom", { first_release_date: 1463097600 });
const CONTROL = game(25222, "Control", { first_release_date: 1566518400 });
const WEATHER = game(9001, "Weather", { cover: null });
const HK = game(14593, "Hollow Knight", { alternative_names: alts("Hollow Knight: Voidheart Edition") });
const CELESTE = game(26226, "Celeste");
const OUTER = game(11737, "Outer Wilds");
const POKEMON = game(1561, "Pokémon Red Version", { alternative_names: alts("Pocket Monsters Aka") });
const ZELDA = game(7346, "The Legend of Zelda: Breath of the Wild");
const MOD = game(5555, "Portal Stories: Mel", { game_type: 5 });
const PORTAL2_BUNDLE = game(5556, "Portal 2", { game_type: 3 });
const NOTIMES = game(7777, "Obscure Thing");
const EVIL = game(666, '<script>alert("x")</script> Evil {{ t:ttb.source }} & Co', {
  url: "javascript:alert(1)",
  slug: "bad slug",
  alternative_names: alts("Evil"),
});
const BG3 = game(119171, "Baldur's Gate 3");
const FOREST = game(9254, "The Forest");
const POPPY = game(157411, "Poppy Playtime");
const POPPY2 = game(203722, "Poppy Playtime: Chapter 2", { game_type: 6 });

const SEARCH = {
  "portal 2": [PORTAL2_BUNDLE, PORTAL2, MOD],
  "witcher 3": [WITCHER_GOTY, BLOOD, WITCHER],
  "the witcher 3": [WITCHER, WITCHER_GOTY, BLOOD],
  "arkham knight": [ARKHAM],
  "gta v": [GTA6, GTA5],
  "gta 5": [GTA5],
  gta5: [GTA5],
  "final fantasy 7": [FF7],
  ff7: [FF7],
  doom: [DOOM93, DOOM16],
  control: [CONTROL],
  weather: [WEATHER],
  "hollow knight": [HK],
  celeste: [CELESTE],
  "outer wilds": [OUTER],
  "pokemon red": [POKEMON],
  "pokémon red": [POKEMON],
  "zelda breath of the wild": [ZELDA],
  "breath of the wild": [ZELDA],
  "obscure thing": [NOTIMES],
  evil: [EVIL],
  "baldur's gate 3": [BG3],
  "the forest": [FOREST],
  poppy: [POPPY2, POPPY],
  "how to tie a tie": [],
};

const TIMES = {
  72: { hastily: 30926, normally: 49562, completely: 82665, count: 812 },
  5556: { hastily: 40000, normally: 50000, completely: 90000, count: 3 },
  1942: { hastily: 186005, normally: 373600, completely: 631322, count: 2048 },
  22439: { hastily: 200000, normally: 400000, completely: 700000, count: 40 },
  12503: { hastily: 54515, normally: 101659, completely: 145653, count: 120 },
  5503: { hastily: 61200, normally: 99000, completely: 151200, count: 340 },
  1020: { hastily: 115560, normally: 172800, completely: 291600, count: 900 },
  1021: { hastily: 190000, normally: 0, completely: 0, count: 4 },
  427: { hastily: 129600, normally: 162000, completely: 280800, count: 610 },
  673: { hastily: 18000, normally: 25200, completely: 36000, count: 150 },
  7351: { hastily: 41760, normally: 59400, completely: 90000, count: 700 },
  25222: { hastily: 42106, normally: 69326, completely: 104961, count: 400 },
  9001: { hastily: 1800, normally: 0, completely: 0, count: 2 },
  14593: { hastily: 97200, normally: 144000, completely: 216000, count: 1500 },
  26226: { hastily: 29880, normally: 46800, completely: 136800, count: 980 },
  11737: { hastily: 61560, normally: 75600, completely: 104400, count: 530 },
  1561: { hastily: 93600, normally: 118800, completely: 302400, count: 77 },
  7346: { hastily: 181080, normally: 349200, completely: 676800, count: 1900 },
  5555: { hastily: 20000, normally: 25000, completely: 30000, count: 50 },
  666: { hastily: 2700, normally: 0, completely: 3610, count: 1 },
  119171: { hastily: 216000, normally: 380000, completely: 590000, count: 640 },
  9254: { hastily: 54000, normally: 97200, completely: 162000, count: 310 },
  157411: { hastily: 3600, normally: 4500, completely: 7200, count: 95 },
  203722: { hastily: 9000, normally: 10800, completely: 14400, count: 130 },
};

const CLIENT_ID = "test-client-id";
const CLIENT_SECRET = "test-client-secret";

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Answers Twitch's token endpoint and IGDB's games and game_time_to_beats endpoints. */
const fakeFetch = ({
  fail = false,
  delayMs = 0,
  tokenStatus = 200,
  rejectTokens = [],
  timesStatus = 200,
  gamesStatus = 200,
  hang = false,
  stallBody = "",
} = {}) => {
  const calls = [];
  let issued = 0;
  const fetcher = async (url, options = {}) => {
    calls.push({ url, options });
    if (hang) {
      await new Promise((resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (options.signal?.aborted) throw new Error("aborted");
    if (fail) throw new Error("network down");
    const parsed = new URL(url);
    // Headers arrive, the body never does, and the abort signal is ignored.
    if (stallBody && parsed.pathname.endsWith(stallBody)) return { ok: true, status: 200, json: () => new Promise(() => {}) };
    if (parsed.href === "https://id.twitch.tv/oauth2/token") {
      if (tokenStatus !== 200) return jsonResponse({ status: tokenStatus, message: "invalid client" }, tokenStatus);
      const body = new URLSearchParams(options.body);
      if (body.get("client_id") !== CLIENT_ID || body.get("client_secret") !== CLIENT_SECRET) {
        return jsonResponse({ status: 403, message: "invalid client secret" }, 403);
      }
      issued += 1;
      return jsonResponse({ access_token: `token-${issued}`, expires_in: 5587808, token_type: "bearer" });
    }
    if (parsed.hostname !== "api.igdb.com") return new Response("missing", { status: 404 });
    const token = String(options.headers?.Authorization ?? "").replace(/^Bearer /, "");
    if (options.headers?.["Client-ID"] !== CLIENT_ID || !token || rejectTokens.includes(token)) {
      return jsonResponse({ message: "Authorization Failure" }, 401);
    }
    const body = String(options.body);
    if (parsed.pathname === "/v4/games") {
      if (gamesStatus !== 200) return jsonResponse([{ title: "error" }], gamesStatus);
      const term = /search "([^"]*)"/.exec(body)?.[1].toLowerCase();
      return jsonResponse(SEARCH[term] ?? []);
    }
    if (parsed.pathname === "/v4/game_time_to_beats") {
      if (timesStatus !== 200) return jsonResponse([{ title: "error" }], timesStatus);
      const ids = /where game_id = \(([\d,]+)\)/.exec(body)[1].split(",").map(Number);
      return jsonResponse(ids.filter((id) => TIMES[id]).map((id) => ({ id: id + 100000, game_id: id, ...TIMES[id] })));
    }
    return new Response("missing", { status: 404 });
  };
  fetcher.calls = calls;
  fetcher.igdbCalls = () => calls.filter(({ url }) => url.startsWith("https://api.igdb.com/"));
  fetcher.tokenCalls = () => calls.filter(({ url }) => url.startsWith("https://id.twitch.tv/"));
  return fetcher;
};

const defaults = Object.fromEntries(slot.settingsSchema.map((field) => [field.key, field.default]));
const sign = (url) => `/api/proxy/image?url=${encodeURIComponent(url)}&sig=test`;
let now = 0;
/** A clock whose sleeps move time forward to the end of the sleep, so concurrent sleeps overlap. */
const fakeClock = () => ({
  now: () => now,
  sleep: async (ms) => {
    const until = now + ms;
    await Promise.resolve();
    now = Math.max(now, until);
  },
});
const realClock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

const setup = ({ fetcher = fakeFetch(), settings = {}, signProxyUrl = sign, useCache } = {}) => {
  _internals.setClock(realClock);
  slot.t = translator;
  slot.init({ template, fetch: fetcher, signProxyUrl, useCache });
  slot.configure({ ...defaults, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, ...settings });
  _internals.clearCaches();
  return fetcher;
};

const EMPTY = { title: "", html: "" };
const run = (query, context = {}) => slot.execute(query, { locale: "en-US", ...context });
const timed = (id, name, count, extra = {}) => ({
  ..._internals.trimGame(game(id, name, extra)),
  times: count ? { hastily: 36000, normally: 0, completely: 0, count } : null,
});
/** The game a whole search finds among the given games, parsed like execute does. */
const answer = (query, games) => {
  const parsed = _internals.parseQuery(query);
  if (!parsed) return null;
  const found = (parsed.whole ? _internals.pick(parsed.whole, false, games) : null) ?? _internals.pick(parsed.term, parsed.keyword, games);
  return found?.name ?? null;
};
const times = (html) =>
  Object.fromEntries(
    [...html.matchAll(/data-ttb-time="(\w+)"><dt class="ttb-label">([^<]*)<\/dt><dd class="ttb-value" data-ttb-seconds="(\d+)">(.*?)<\/dd>/g)].map(
      (m) => [m[1], { label: m[2], seconds: Number(m[3]), value: m[4] }],
    ),
  );
const gameId = (html) => html.match(/data-ttb-game="([^"]*)"/)?.[1] ?? null;
const coverSrc = (html) => html.match(/src="([^"]*)"[^>]*data-ttb-cover/)?.[1] ?? null;
const unsign = (src) => (src ? decodeURIComponent(src.match(/url=([^&]*)/)[1]) : null);
const rawGames = (term) => (SEARCH[term] ?? []).map((raw) => ({ ..._internals.trimGame(raw), times: TIMES[raw.id] ?? null }));
const pickName = (term, keyword = false) => _internals.pick(term, keyword, rawGames(term.toLowerCase()))?.name ?? null;
const pickId = (term, keyword = false) => _internals.pick(term, keyword, rawGames(term.toLowerCase()))?.id ?? null;

// ---------------------------------------------------------------- contract

test("plugin shape matches the degoog slot contract", () => {
  assert.equal(typeof slot.name, "string");
  assert.equal(typeof slot.description, "string");
  assert.equal(typeof slot.trigger, "function");
  assert.equal(typeof slot.execute, "function");
  assert.equal(slot.position, "knowledge-panel");
  assert.ok(slot.slotPositions.includes(slot.position));
  assert.equal(slot.isClientExposed, false);
  assert.equal(slot.supportsNojs, true);
  assert.equal(slot.waitForResults, undefined);
  assert.equal(mod.default.slot, slot);
  const reserved = ["disabled", "slotPosition", "slotSearchTypes", "priority", "score", "outgoingTransport", "searchTypeOverride", "theme", "shortcuts"];
  for (const field of slot.settingsSchema) {
    assert.ok(!reserved.includes(field.key), field.key);
    assert.equal(typeof field.default, "string", field.key);
  }
  for (const key of ["clientId", "clientSecret"]) {
    const field = slot.settingsSchema.find((f) => f.key === key);
    assert.equal(field.type, "password", key);
    assert.equal(field.secret, true, key);
    assert.equal(field.default, "", key);
  }
});

test("manifest and root README list the plugin", async () => {
  const entry = manifest.plugins.find((plugin) => plugin.path === "plugins/time-to-beat");
  assert.ok(entry);
  assert.equal(entry.type, "slot");
  assert.match(entry.version, /^\d+\.\d+\.\d+$/);
  assert.match(await readFile("README.md", "utf8"), /\(plugins\/time-to-beat\)/);
  assert.match(_internals.userAgent, new RegExp(`/${entry.version.replace(/\./g, "\\.")} `));
});

test("locales share the same keys as en.json and are safe to interpolate", () => {
  const keys = (obj, prefix = "") =>
    Object.entries(obj).flatMap(([key, value]) =>
      value && typeof value === "object" ? keys(value, `${prefix}${key}.`) : [`${prefix}${key}`],
    );
  const expected = keys(locales.en).sort();
  for (const [lang, bank] of Object.entries(locales)) {
    assert.deepEqual(keys(bank).sort(), expected, lang);
    for (const key of expected) assert.doesNotMatch(lookup(bank, key), /[<>"&]/, `${lang}:${key}`);
  }
  for (const field of slot.settingsSchema) assert.equal(locales.en.ttb.settings[field.key].label, field.label, field.key);
});

// ---------------------------------------------------------------- triggers

test("nothing triggers until both credentials are set", () => {
  setup({ settings: { clientId: "", clientSecret: "" } });
  assert.equal(slot.trigger("hollow knight"), false);
  assert.equal(slot.trigger("how long to beat celeste"), false);
  setup({ settings: { clientSecret: " " } });
  assert.equal(slot.trigger("hollow knight"), false);
  setup();
  assert.equal(slot.trigger("hollow knight"), true);
});

test("bare titles and keyword phrases trigger", () => {
  setup();
  const cases = {
    "hollow knight": { term: "hollow knight", keyword: false },
    "  Hollow   Knight?  ": { term: "Hollow Knight", keyword: false },
    "how long to beat celeste": { term: "celeste", keyword: true },
    "How long does it take to beat Elden Ring?": { term: "Elden Ring", keyword: true },
    "how long to finish outer wilds": { term: "outer wilds", keyword: true },
    "time to beat portal 2": { term: "portal 2", keyword: true },
    "hltb hades": { term: "hades", keyword: true },
    "howlongtobeat hades": { term: "hades", keyword: true },
    "outer wilds hltb": { term: "outer wilds", keyword: true },
    "portal 2 how long to beat": { term: "portal 2", keyword: true },
    "celeste playtime": { term: "celeste", keyword: false, whole: "celeste playtime" },
    "celeste play time": { term: "celeste", keyword: false, whole: "celeste play time" },
    "elden ring game length": { term: "elden ring", keyword: false, whole: "elden ring game length" },
    "baldur’s gate 3": { term: "baldur's gate 3", keyword: false },
    "pokémon red": { term: "pokémon red", keyword: false },
    "hltb: celeste": { term: "celeste", keyword: true },
  };
  for (const [query, expected] of Object.entries(cases)) {
    assert.equal(slot.trigger(query), true, query);
    assert.deepEqual(_internals.parseQuery(query), expected, query);
  }
});

test("searches that are not game titles don't trigger", () => {
  setup();
  for (const query of [
    "",
    "a",
    "!g hollow knight",
    "hltb",
    "how long to beat",
    "time to beat",
    "playtime",
    "site:igdb.com celeste",
    "https://www.igdb.com/games/celeste",
    "www.celeste.com",
    "2048",
    "1 2 3",
    "one two three four five six seven eight nine",
    "x".repeat(101),
    "a ".repeat(150),
  ]) {
    assert.equal(slot.trigger(query), false, JSON.stringify(query));
  }
});

test("bare matching off still allows keyword phrases", () => {
  setup({ settings: { bareMatch: "false" } });
  assert.equal(slot.trigger("hollow knight"), false);
  assert.equal(slot.trigger("how long to beat hollow knight"), true);
  assert.equal(slot.trigger("hollow knight hltb"), true);
  assert.deepEqual(_internals.parseQuery("celeste playtime"), { term: "celeste", keyword: false }, "only the title is looked up");
});

test("every README trigger example triggers", () => {
  setup();
  const table = readme.slice(readme.indexOf("## Triggers"), readme.indexOf("## Settings"));
  const examples = [...table.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1]);
  assert.ok(examples.length >= 6);
  for (const query of examples) assert.equal(slot.trigger(query), true, query);
});

test("trigger stays linear on huge input", () => {
  setup();
  const time = (query) => {
    const start = process.hrtime.bigint();
    for (let i = 0; i < 200; i += 1) slot.trigger(query);
    return Number(process.hrtime.bigint() - start) / 1e6;
  };
  for (const unit of ["a ", "!", "a:", "' "]) {
    const small = unit.repeat(5_000);
    const large = unit.repeat(40_000);
    time(small);
    const ratio = time(large) / Math.max(time(small), 0.5);
    assert.ok(ratio < 16, `${JSON.stringify(unit)} grew ${ratio.toFixed(1)}x for 8x input`);
  }
  for (const query of ["a ".repeat(99), "x".repeat(199) + "!", "!".repeat(199), "hltb ".repeat(39)]) {
    const start = process.hrtime.bigint();
    slot.trigger(query);
    assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 20, "a single near-limit query is fast");
  }
});

// ---------------------------------------------------------------- matching

test("titles are compared without case, accents, punctuation or a leading article", () => {
  const key = (text) => _internals.key(text).tokens.join(" ");
  assert.equal(key("The Witcher 3: Wild Hunt"), "witcher 3 wild hunt");
  assert.equal(key("Pokémon Red"), "pokemon red");
  assert.equal(key("Baldur’s Gate 3"), "baldurs gate 3");
  assert.equal(key("Ratchet & Clank"), "ratchet and clank");
  assert.equal(key("The"), "the");
  assert.deepEqual(_internals.key("Final Fantasy VII").folded, ["final", "fantasy", "7"]);
});

test("a search picks the game it names", () => {
  assert.equal(pickId("portal 2"), 72, "bundle with the same name is skipped");
  assert.equal(pickName("hollow knight"), "Hollow Knight");
  assert.equal(pickName("the witcher 3"), "The Witcher 3: Wild Hunt", "name before the subtitle");
  assert.equal(pickName("witcher 3"), "The Witcher 3: Wild Hunt", "leading article is optional");
  assert.equal(pickName("arkham knight"), "Batman: Arkham Knight", "subtitle");
  assert.equal(pickName("gta v"), "Grand Theft Auto V", "alternative name beats a looser match");
  assert.equal(pickName("gta 5"), "Grand Theft Auto V");
  assert.equal(pickName("gta5"), "Grand Theft Auto V", "spaces don't matter");
  assert.equal(pickName("final fantasy 7"), "Final Fantasy VII", "Roman numerals match digits");
  assert.equal(pickName("ff7"), "Final Fantasy VII");
  assert.equal(pickId("doom"), 7351, "the most-timed of two exact matches");
  assert.equal(pickName("control"), "Control");
  assert.equal(pickName("zelda breath of the wild"), "The Legend of Zelda: Breath of the Wild", "end of the name");
  assert.equal(pickName("breath of the wild"), "The Legend of Zelda: Breath of the Wild", "subtitle");
});

test("loose and thin matches show nothing", () => {
  assert.equal(pickName("weather"), null, "a one-word search needs enough submitted times");
  assert.equal(pickName("obscure thing"), null, "no times at all");
  assert.equal(pickName("pokemon red"), null, "a bare search must name the game");
  assert.equal(pickName("pokemon red", true), "Pokémon Red Version", "a keyword search may name part of it");
  assert.equal(pickName("how to tie a tie"), null);
  assert.equal(_internals.pick("portal stories mel", false, rawGames("portal 2")), null, "mods never match");
  assert.equal(_internals.pick("", false, rawGames("portal 2")), null);
  assert.equal(_internals.pick("portal 2", false, null), null);
});

test("edition subtitles don't count as game names", () => {
  const games = [
    { ..._internals.trimGame(game(1, "Some Game: Definitive Edition")), times: { hastily: 3600, normally: 0, completely: 0, count: 50 } },
  ];
  assert.equal(_internals.pick("definitive edition", false, games), null);
  assert.equal(_internals.pick("some game", false, games), null, "nor does the part before an edition subtitle");
  assert.equal(_internals.pick("some game", true, games)?.id, 1, "with a phrase the edition stands in for the game");
});

test("a one-word search needs the main part of the name, not just its first word", () => {
  const games = [{ ..._internals.trimGame(game(2, "Halo: The Master Chief Collection")), times: { hastily: 36000, normally: 0, completely: 0, count: 500 } }];
  assert.equal(_internals.pick("halo", false, games), null);
  assert.equal(_internals.pick("halo", true, games)?.id, 2);
});

test("an edition's name doesn't name the game, and name and alternative name rank alike", () => {
  const withTimes = (raw, count) => ({ ..._internals.trimGame(raw), times: { hastily: 0, normally: 36000, completely: 0, count } });
  const fifa = [withTimes(game(10, "FIFA 23: Legacy Edition"), 2), withTimes(game(11, "FIFA 23"), 1)];
  assert.equal(_internals.pick("fifa 23", false, fifa), null, "the edition doesn't stand in for the game");
  assert.equal(_internals.pick("fifa 23", true, fifa)?.id, 11);
  const spidey = [withTimes(game(20, "Spider-Man"), 2), withTimes(game(21, "Marvel's Spider-Man", { alternative_names: alts("Spider-Man") }), 14)];
  assert.equal(_internals.pick("spider-man", true, spidey)?.id, 21, "the most-timed game wins between name and alternative name");
});

test("bare searches need more than one submitted time, one word needs five", () => {
  const one = (name, count) => [{ ..._internals.trimGame(game(3, name)), times: { hastily: 36000, normally: 0, completely: 0, count } }];
  assert.equal(_internals.pick("metroid dread", false, one("Metroid Dread", 1)), null);
  assert.equal(_internals.pick("metroid dread", false, one("Metroid Dread", 2))?.id, 3);
  assert.equal(_internals.pick("metroid dread", true, one("Metroid Dread", 1))?.id, 3);
  assert.equal(_internals.pick("spider-man", false, one("Spider-Man", 4)), null, "a hyphenated word is one word");
  assert.equal(_internals.pick("spider-man", false, one("Spider-Man", 5))?.id, 3);
  assert.equal(_internals.pick("spider-man", true, one("Spider-Man", 1))?.id, 3);
});

test("times that can't be right next to the others are left out", () => {
  const sane = (hastily, normally, completely) => {
    const t = _internals.sane({ hastily: hastily * H, normally: normally * H, completely: completely * H, count: 9 });
    return [t.hastily / H, t.normally / H, t.completely / H];
  };
  assert.deepEqual(sane(1465, 420, 1698.5), [0, 420, 1698.5], "a rushed run longer than twice a normal one");
  assert.deepEqual(sane(128, 132, 5649.5), [128, 132, 0], "100% over ten times a normal run");
  assert.deepEqual(sane(10, 0, 150), [10, 0, 0], "100% over ten times a rushed run when there is no normal one");
  assert.deepEqual(sane(10, 8, 50), [10, 8, 50], "small disagreements stay");
  assert.deepEqual(sane(0, 300, 100), [0, 0, 100], "a normal run over twice a 100% one");
  assert.deepEqual(sane(115, 126.5, 533), [115, 126.5, 533]);
  assert.equal(_internals.sane(null), null);
  const games = [{ ..._internals.trimGame(game(4, "Odd Game")), times: { hastily: 5000 * H, normally: 10 * H, completely: 0, count: 9 } }];
  assert.equal(_internals.pick("odd game", false, games).times.hastily, 0);
  games[0].times.normally = 0;
  assert.equal(_internals.pick("odd game", false, games).times.hastily, 5000 * H, "nothing to compare with");
});

test("a phrase doesn't make an everyday word a game that merely contains it", () => {
  setup();
  const games = [
    timed(30, "Football Manager 2024", 900),
    timed(31, "Book of Demons", 120),
    timed(32, "Traffic Giant", 15),
    timed(33, "Marathon Infinity", 40),
    timed(34, "Disney's The Jungle Book", 60),
  ];
  for (const query of [
    "football game length",
    "football playtime",
    "how long to finish a book",
    "time to beat traffic",
    "how long to complete a marathon",
    "hltb football",
  ]) {
    assert.equal(answer(query, games), null, query);
  }
  assert.equal(answer("hltb football manager", games), "Football Manager 2024", "two words of a name still find it");
  assert.equal(answer("how long to beat book of demons", games), "Book of Demons");
  assert.equal(_internals.pick("football manager", true, [timed(30, "Football Manager 2024", 4)]), null, "but only a well-timed game");
  assert.equal(answer("hltb skyrim", [timed(35, "The Elder Scrolls V: Skyrim", 1)]), "The Elder Scrolls V: Skyrim", "a one-word subtitle");
});

test("a title before playtime or game length must name the game like a bare search", () => {
  setup();
  const celeste = [timed(40, "Celeste", 980)];
  assert.equal(answer("celeste playtime", celeste), "Celeste");
  assert.equal(answer("celeste game length", celeste), "Celeste");
  assert.equal(answer("celeste playtime", [timed(40, "Celeste", 4)]), null, "a one-word title needs five submitted times");
  const poppy = [timed(41, "Poppy Playtime: Chapter 2", 130, { game_type: 6 }), timed(42, "Poppy Playtime", 95), timed(43, "Poppy", 300)];
  assert.equal(answer("poppy playtime", poppy), "Poppy Playtime", "the whole search is a title first");
  assert.equal(answer("poppy playtime hltb", poppy), "Poppy Playtime");
});

test("a leading article doesn't get a one-word search past the five-time rule", () => {
  const weather = rawGames("weather");
  assert.equal(_internals.pick("weather", false, weather), null);
  for (const term of ["the weather", "The Weather", "a weather", "an weather"]) assert.equal(_internals.pick(term, false, weather), null, term);
  assert.equal(_internals.pick("the forest", false, [timed(50, "The Forest", 4)]), null);
  assert.equal(_internals.pick("the forest", false, [timed(50, "The Forest", 5)])?.id, 50);
  assert.equal(_internals.pick("the last guardian", false, [timed(51, "The Last Guardian", 2)])?.id, 51, "two words after the article");
});

test("an add-on never answers a search for its base game", () => {
  const hollow = [timed(60, "Hollow Knight", 0), timed(61, "Hollow Knight: Godmaster", 80, { game_type: 1 })];
  assert.equal(_internals.pick("hollow knight", false, hollow), null);
  assert.equal(_internals.pick("hollow knight", true, hollow), null);
  assert.equal(_internals.pick("godmaster", true, hollow)?.id, 61, "its own name still finds it");
  const witcher = [
    timed(62, "The Witcher 3: Wild Hunt", 0),
    timed(63, "The Witcher 3: Wild Hunt - Blood and Wine", 120, { game_type: 2 }),
    timed(64, "The Witcher 3: Wild Hunt - Hearts of Stone", 90, { game_type: 2 }),
  ];
  assert.equal(_internals.pick("witcher 3", false, witcher), null);
  assert.equal(_internals.pick("witcher 3", true, witcher), null);
  assert.equal(_internals.pick("the witcher 3 wild hunt", true, witcher), null);
  assert.equal(_internals.pick("blood and wine", false, witcher)?.id, 63);
  assert.equal(_internals.pick("witcher 3 blood and wine", true, witcher)?.id, 63);
  const both = [timed(65, "Hollow Knight", 1500), timed(66, "Hollow Knight: Godmaster", 9000, { game_type: 1 })];
  assert.equal(_internals.pick("hollow knight", true, both)?.id, 65, "however many times the add-on has");
});

test("a game with exactly the searched name is the only answer", () => {
  const games = [timed(70, "Prey", 0), timed(71, "Prey: Mooncrash", 200), timed(72, "Prey for the Gods", 300)];
  assert.equal(_internals.pick("prey", true, games), null);
  assert.equal(_internals.pick("prey", false, games), null);
  const thin = [timed(73, "Dark Souls", 1), timed(74, "Dark Souls: Remastered Stories", 400)];
  assert.equal(_internals.pick("dark souls", false, thin), null, "too few times is no reason to show a longer-named game");
});

test("common phrases that are only part of a name show nothing", () => {
  setup();
  const games = [
    timed(80, "Alone in the Dark", 300),
    timed(81, "The House of the Dead", 150),
    timed(82, "Poppy Playtime: Chapter 2", 130),
    timed(83, "Final Fantasy VII Remake: Part II", 500),
    timed(84, "The Witcher 3: Wild Hunt - Game of the Year Edition", 40),
    timed(85, "Life is Strange: Episode 1", 70),
  ];
  for (const query of ["in the dark", "of the dead", "the dead", "chapter 2", "part 2", "part ii", "episode 1", "game of the year edition", "wild hunt game of the year edition"]) {
    assert.equal(answer(query, games), null, query);
  }
  assert.equal(answer("hltb chapter 2", games), null);
  assert.equal(answer("alone in the dark", games), "Alone in the Dark");
  assert.equal(answer("house of the dead", games), "The House of the Dead");
  assert.equal(answer("zelda breath of the wild", rawGames("zelda breath of the wild")), "The Legend of Zelda: Breath of the Wild");
});

// ---------------------------------------------------------------- lookups and rendering

test("renders a card with the three times, year, cover and link", async () => {
  const fetcher = setup();
  const { title, html } = await run("portal 2");
  assert.equal(title, "Portal 2");
  assert.equal(gameId(html), "72");
  assert.deepEqual(times(html), {
    main: { label: "Main Story", seconds: 30926, value: "8.5 hr" },
    extra: { label: "Main + Sides", seconds: 49562, value: "14 hr" },
    complete: { label: "Completionist", seconds: 82665, value: "23 hr" },
  });
  assert.match(html, /data-ttb-year>2011</);
  assert.match(html, /data-ttb-count="812">812 submitted times</);
  assert.match(html, /href="https:\/\/www\.igdb\.com\/games\/portal-2"[^>]*data-ttb-link>Portal 2</);
  assert.match(html, /data-ttb-source><span>View on IGDB<\/span>/);
  assert.equal(unsign(coverSrc(html)), "https://images.igdb.com/igdb/image/upload/t_cover_big/co72.jpg");
  assert.match(html, /alt="Portal 2 cover"/);
  assert.doesNotMatch(html, /\{\{|ttb\.\w|src="http/);
  assert.equal(fetcher.tokenCalls().length, 1);
  assert.equal(fetcher.igdbCalls().length, 2);
});

test("requests carry the credentials, token and a quoted search", async () => {
  const fetcher = setup();
  await run('how long to beat portal "2"\\');
  const [token, games, ttb] = fetcher.calls;
  assert.equal(token.url, "https://id.twitch.tv/oauth2/token");
  assert.equal(token.options.method, "POST");
  assert.doesNotMatch(token.url, /secret/, "the secret goes in the body, not the URL");
  assert.equal(new URLSearchParams(token.options.body).get("grant_type"), "client_credentials");
  assert.equal(games.url, "https://api.igdb.com/v4/games");
  assert.equal(games.options.method, "POST");
  assert.equal(games.options.headers["Client-ID"], CLIENT_ID);
  assert.equal(games.options.headers.Authorization, "Bearer token-1");
  assert.equal(games.options.headers["User-Agent"], _internals.userAgent);
  assert.match(games.options.body, /^search "portal 2"; fields [a-z_.,]+; limit 20;$/);
  assert.equal(ttb.url, "https://api.igdb.com/v4/game_time_to_beats");
  assert.match(ttb.options.body, /where game_id = \(5556,72,5555\);/);
  assert.equal(_internals.quoted('a "b" \\c\n'), '"a b c"');
});

test("missing times show a dash, minutes under an hour, and no cover when there is none", async () => {
  setup();
  const { html } = await run("hltb evil");
  const rows = times(html);
  assert.equal(rows.main.value, "45 min");
  assert.match(rows.extra.value, /^<span aria-hidden="true">–<\/span><span class="ttb-sr">No time submitted yet<\/span>$/);
  assert.equal(rows.complete.value, "1 hr");
  assert.equal(unsign(coverSrc(html)), "https://images.igdb.com/igdb/image/upload/t_cover_big/co666.jpg");
  const weather = rawGames("weather").map((g) => ({ ...g, times: { ...g.times, count: 50 } }));
  assert.equal(_internals.pick("weather", false, weather).image, "", "no cover in the data");
});

test("durations round to half hours and five minutes", () => {
  const d = (seconds, locale = "en-US") => _internals.duration(seconds, locale);
  assert.equal(d(0), "");
  assert.equal(d(60), "5 min");
  assert.equal(d(1500), "25 min");
  assert.equal(d(3300), "55 min");
  assert.equal(d(3500), "1 hr");
  assert.equal(d(5400), "1.5 hr");
  assert.equal(d(186005), "51.5 hr");
  assert.equal(d(631322), "175.5 hr");
  assert.equal(d(5400, "de-DE").replace(/\s/g, " "), "1,5 Std.");
});

test("hostile names and links are escaped", async () => {
  setup();
  const { title, html } = await run("hltb evil");
  assert.equal(title, EVIL.name, "degoog escapes the plain-text title itself");
  assert.doesNotMatch(html, /<script|\{\{/);
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; Evil &#123;&#123; t:ttb\.source }} &amp; Co/);
  assert.match(html, /href="https:\/\/www\.igdb\.com\/games\/"/, "a bad URL and slug fall back to IGDB's games page");
});

test("the card is translated", async () => {
  setup();
  const de = (await run("portal 2", { locale: "de-DE" })).html;
  assert.match(de, /<dt class="ttb-label">Hauptstory</);
  assert.match(de, /8,5\sStd\./);
  assert.match(de, /812 eingereichte Zeiten/);
  const fr = (await run("portal 2", { locale: "fr-FR" })).html;
  assert.match(fr, /Voir sur IGDB/);
  const bad = (await run("portal 2", { locale: "not a locale!!" })).html;
  assert.match(bad, /Main Story/);
});

test("cover art can be turned off", async () => {
  setup({ settings: { showImage: "false" } });
  const { html } = await run("portal 2");
  assert.equal(coverSrc(html), null);
  assert.doesNotMatch(html, /<img/);
});

test("no panel for searches IGDB can't answer", async () => {
  setup();
  for (const query of ["how to tie a tie", "weather", "obscure thing", "pokemon red", "unknown game"]) {
    assert.deepEqual(await run(query), { title: "", html: "" }, query);
  }
});

// ---------------------------------------------------------------- tokens, caching and limits

test("the token is reused, and a refused one is replaced once", async () => {
  const fetcher = setup();
  await run("portal 2");
  await run("celeste");
  assert.equal(fetcher.tokenCalls().length, 1);
  const refusing = setup({ fetcher: fakeFetch({ rejectTokens: ["token-1"] }) });
  const { html } = await run("celeste");
  assert.match(html, /data-ttb-game="26226"/);
  assert.equal(refusing.tokenCalls().length, 2);
});

test("rejected credentials stop lookups until the settings change", async () => {
  const fetcher = setup({ fetcher: fakeFetch({ tokenStatus: 400 }) });
  assert.deepEqual(await run("portal 2"), { title: "", html: "" });
  assert.deepEqual(await run("celeste"), { title: "", html: "" });
  assert.equal(fetcher.tokenCalls().length, 1, "not retried within ten minutes");
  assert.equal(fetcher.igdbCalls().length, 0);
  assert.equal(_internals.health().pausedUntil, 0, "bad credentials are no outage");
  const good = fakeFetch();
  slot.init({ template, fetch: good, signProxyUrl: sign });
  slot.configure({ ...defaults, clientId: CLIENT_ID, clientSecret: "new-secret" });
  slot.configure({ ...defaults, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  assert.match((await run("portal 2")).html, /data-ttb-game="72"/);
});

test("answers are cached, shared by bare and keyword searches, and misses too", async () => {
  const fetcher = setup();
  await run("portal 2");
  await run("how long to beat Portal 2");
  await run("PORTAL 2 hltb");
  assert.equal(fetcher.igdbCalls().length, 2);
  await run("how to tie a tie");
  await run("how to tie a tie");
  assert.equal(fetcher.igdbCalls().length, 3, "a search with no games makes one request, once");
  await Promise.all([run("celeste"), run("celeste")]);
  assert.equal(fetcher.igdbCalls().length, 5, "concurrent lookups share one request");
});

test("each spelling gets its own answer", async () => {
  const fetcher = setup();
  assert.deepEqual(await run("baldurs gate 3"), EMPTY, "IGDB finds nothing for this spelling");
  assert.match((await run("baldur’s gate 3")).html, /data-ttb-game="119171"/, "which says nothing about the right one");
  assert.match((await run("Baldur's Gate 3 hltb")).html, /data-ttb-game="119171"/);
  assert.equal(fetcher.igdbCalls().length, 3, "case and curly apostrophes share an entry");
  assert.deepEqual(await run("forest hltb"), EMPTY);
  assert.match((await run("the forest")).html, /data-ttb-game="9254"/, "a miss without the article doesn't hide the title with it");
  for (const { options } of fetcher.igdbCalls().filter(({ url }) => url.endsWith("/games"))) {
    assert.match(options.body, /^search "[^"A-Z]+";/, "the term is sent in lower case, as it is cached");
  }
});

test("the whole search finds a title that ends in playtime", async () => {
  setup();
  assert.match((await run("poppy playtime")).html, /data-ttb-game="157411"/);
  setup({ settings: { bareMatch: "false" } });
  assert.deepEqual(await run("poppy playtime"), EMPTY, "with bare matching off only the title before the phrase counts");
});

test("failed lookups are not cached", async () => {
  setup({ fetcher: fakeFetch({ timesStatus: 500 }) });
  assert.deepEqual(await run("portal 2"), { title: "", html: "" });
  const good = fakeFetch();
  assert.match((await run("portal 2", { fetch: good })).html, /data-ttb-game="72"/);
  assert.equal(good.igdbCalls().length, 2);
});

test("the shared cache stores JSON under hashed keys and can be down", async () => {
  const namespaces = new Map();
  const useCache = (ns) => {
    if (!namespaces.has(ns)) {
      const data = new Map();
      namespaces.set(ns, {
        data,
        get: async (key) => (data.has(key) ? JSON.parse(data.get(key)) : null),
        set: async (key, value) => void data.set(key, JSON.stringify(value)),
        delete: async (key) => void data.delete(key),
        clear: async () => data.clear(),
      });
    }
    return namespaces.get(ns);
  };
  const fetcher = setup({ useCache });
  assert.match((await run("portal 2")).html, /data-ttb-game="72"/);
  assert.deepEqual([...namespaces.keys()], ["ext:time-to-beat:games"]);
  const cache = namespaces.get("ext:time-to-beat:games");
  for (const key of cache.data.keys()) assert.match(key, /^[0-9a-f]{64}$/);
  _internals.clearCaches();
  assert.match((await run("portal 2")).html, /data-ttb-game="72"/);
  assert.equal(fetcher.igdbCalls().length, 2, "a second process reads the shared entry");

  const down = { get: async () => { throw new Error("valkey down"); }, set: async () => { throw new Error("valkey down"); } };
  setup({ useCache: () => down });
  assert.match((await run("portal 2")).html, /data-ttb-game="72"/);
});

test("uncached lookups are budgeted per minute", async () => {
  now = 1_000_000;
  const fetcher = setup();
  _internals.setClock(fakeClock());
  const limit = _internals.budgetPerMinute;
  for (let i = 0; i < limit; i += 1) await run(`unknown game ${i}`);
  const before = fetcher.igdbCalls().length;
  assert.deepEqual(await run("portal 2"), { title: "", html: "" });
  assert.equal(fetcher.igdbCalls().length, before);
  now += 60_000;
  assert.match((await run("portal 2")).html, /data-ttb-game="72"/);
  _internals.setClock(realClock);
});

test("requests to IGDB are spaced under four a second", async () => {
  now = 5_000_000;
  const starts = [];
  const fetcher = fakeFetch();
  const timed = async (url, options) => {
    if (url.startsWith("https://api.igdb.com/")) starts.push(now);
    return fetcher(url, options);
  };
  setup({ fetcher: timed });
  _internals.setClock(fakeClock());
  await Promise.all(["portal 2", "celeste", "control", "outer wilds"].map((query) => run(query)));
  assert.equal(starts.length, 8);
  const sorted = [...starts].sort((a, b) => a - b);
  for (let i = 4; i < sorted.length; i += 1) assert.ok(sorted[i] - sorted[i - 4] >= 1000, `request ${i} within a second of ${i - 4}`);
  _internals.setClock(realClock);
});

test("repeated server failures pause lookups", async () => {
  const fetcher = setup({ fetcher: fakeFetch({ gamesStatus: 503 }) });
  for (const query of ["portal 2", "celeste", "control"]) assert.deepEqual(await run(query), { title: "", html: "" });
  assert.ok(_internals.health().pausedUntil > Date.now());
  const before = fetcher.calls.length;
  assert.deepEqual(await run("outer wilds"), { title: "", html: "" });
  assert.equal(fetcher.calls.length, before, "paused: nothing is sent");
});

test("failures of the times endpoint alone pause lookups too", async () => {
  const fetcher = setup({ fetcher: fakeFetch({ timesStatus: 500 }) });
  for (const query of ["portal 2", "celeste", "control"]) assert.deepEqual(await run(query), EMPTY);
  assert.ok(_internals.health().pausedUntil > Date.now(), "the good games answers in between don't reset the count");
  const before = fetcher.calls.length;
  assert.deepEqual(await run("outer wilds"), EMPTY);
  assert.equal(fetcher.calls.length, before, "paused: nothing is sent");
});

test("a late answer for old credentials doesn't block the new ones", async () => {
  const good = fakeFetch();
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const fetcher = async (url, options) => {
    const old = url.startsWith("https://id.twitch.tv/") && new URLSearchParams(options.body).get("client_secret") !== CLIENT_SECRET;
    if (old) await held;
    return good(url, options);
  };
  setup({ fetcher, settings: { clientSecret: "mistyped" } });
  const first = run("portal 2");
  await new Promise((resolve) => setTimeout(resolve, 20));
  slot.configure({ ...defaults, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const second = run("celeste");
  release();
  assert.deepEqual(await first, EMPTY);
  assert.match((await second).html, /data-ttb-game="26226"/, "a search started before the old answer arrived");
  assert.match((await run("portal 2")).html, /data-ttb-game="72"/, "and one after it");
  assert.equal(good.tokenCalls().length, 2);
});

test("a body that stalls after the headers is cut off like any other request", { timeout: 20000 }, async () => {
  for (const stallBody of ["/oauth2/token", "/games"]) {
    setup({ fetcher: fakeFetch({ stallBody }) });
    const start = Date.now();
    assert.deepEqual(await run("portal 2"), EMPTY, stallBody);
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 3900 && elapsed < 6000, `${stallBody} took ${elapsed} ms`);
    const good = fakeFetch();
    assert.match((await run("portal 2", { fetch: good })).html, /data-ttb-game="72"/, `${stallBody}: the next search is not stuck behind it`);
  }
});

test("a hanging server costs one request timeout, not the whole slot budget", { timeout: 15000 }, async () => {
  setup({ fetcher: fakeFetch({ hang: true }) });
  const start = Date.now();
  assert.deepEqual(await run("portal 2"), { title: "", html: "" });
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 3900 && elapsed < 6000, `took ${elapsed} ms`);
});

test("the request context's fetch and image signer win over the ones from init", async () => {
  const initFetch = setup();
  const contextFetch = fakeFetch();
  const { html } = await run("portal 2", { fetch: contextFetch, signProxyUrl: (url) => `/ctx?u=${encodeURIComponent(url)}` });
  assert.match(html, /src="\/ctx\?u=/);
  assert.equal(initFetch.calls.length, 0);
  assert.equal(contextFetch.calls.length, 3);
});

test("no fetch at all shows nothing", async () => {
  setup();
  slot.init({ template, signProxyUrl: sign });
  assert.deepEqual(await run("portal 2"), { title: "", html: "" });
});
