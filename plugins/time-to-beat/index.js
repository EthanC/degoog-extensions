import { createHash } from "node:crypto";

const NS = "ttb";
const VERSION = "1.0.1";
const USER_AGENT = `degoog-time-to-beat/${VERSION} (+https://github.com/EthanC/degoog-extensions)`;
const TOKEN_URL = "https://id.twitch.tv/oauth2/token";
const API_URL = "https://api.igdb.com/v4";
const COVER_URL = "https://images.igdb.com/igdb/image/upload/t_cover_big";
const GAME_URL = "https://www.igdb.com/games/";

const MAX_INPUT = 200;
const MAX_TERM = 100;
const MAX_TERM_WORDS = 8;
const SEARCH_LIMIT = 20;
const REQUEST_TIMEOUT_MS = 4000;
// degoog drops a slot after 10 s, so the card is rendered by 9 s at the latest.
const EXECUTE_BUDGET_MS = 9000;
const MIN_REQUEST_MS = 800;
const HIT_CACHE_MS = 24 * 3600 * 1000;
const MISS_CACHE_MS = 6 * 3600 * 1000;
const CACHE_VERSION = 1;
const LOCAL_CACHE_LIMIT = 1000;
// Uncached lookups allowed per minute across all visitors. Each costs IGDB at most two requests.
const LOOKUP_BUDGET_PER_MINUTE = 60;
// IGDB allows four requests per second.
const GATE_SPACING_MS = 260;
const GATE_QUEUE = 8;
// Three server failures within a minute pause lookups for five minutes.
const PAUSE_MS = 5 * 60 * 1000;
const PAUSE_FAILURES = 3;
const PAUSE_WINDOW_MS = 60_000;
// Rejected credentials are not tried again for ten minutes, or until the settings change.
const BAD_AUTH_MS = 10 * 60 * 1000;
const TOKEN_MARGIN_MS = 3600 * 1000;
const TOKEN_MAX_MS = 30 * 24 * 3600 * 1000;
// Submitted times a game needs before a card shows. A bare one-word search ("control", "inside")
// needs more, so a little-known game named after an everyday word doesn't take over the search.
const MIN_COUNT_SINGLE_WORD = 5;
const MIN_COUNT_BARE = 2;
const MIN_COUNT_KEYWORD = 1;
// A phrase search that only finds its words somewhere in a longer name needs as many as a one-word search.
const MIN_COUNT_LOOSE = 5;
// IGDB's times are plain averages of few submissions, so one silly entry can wreck one. A rushed run
// that takes over twice a normal one, or a 100% run over ten times longer, is left out.
const MAX_RUSH_RATIO = 2;
const MAX_COMPLETE_RATIO = 10;

const GAME_FIELDS = "name,slug,url,first_release_date,game_type,cover.image_id,alternative_names.name";
// IGDB game types that never have their own completion times: bundles, mods, packs and updates.
const SKIPPED_TYPES = new Set([3, 5, 13, 14]);
// Add-ons, expansions, episodes and seasons. "Base Game: Add-on" answers a search for the add-on, never one for the base game.
const ADDON_TYPES = new Set([1, 2, 6, 7]);
const ARTICLES = new Set(["the", "a", "an"]);
// Words that say nothing about which game is meant. Part of a name only counts when the search has other words too.
const STOP_WORDS = new Set([
  "the", "a", "an", "of", "in", "on", "at", "to", "for", "and", "or", "with", "from", "by", "is", "it", "as", "be", "this", "that",
]);
// "Chapter 2" and "Part II" are subtitles of many games and name none of them.
const NUMBERING_WORDS = new Set(["chapter", "part", "episode", "volume", "vol", "book", "act", "season", "disc"]);
const ROMAN = new Map(
  ["ii", "iii", "iv", "v", "vi", "vii", "viii", "ix", "xi", "xii", "xiii", "xiv", "xv", "xvi"].map((numeral, i) => [
    numeral,
    String([2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16][i]),
  ]),
);
// A subtitle such as "Definitive Edition" names a release, not a game.
const EDITION_WORDS = new Set([
  "edition", "remaster", "remastered", "remake", "cut", "collection", "version", "goty", "hd", "bundle", "pack",
  "dlc", "soundtrack", "demo", "definitive", "complete", "deluxe", "ultimate", "anniversary", "trilogy",
]);
const PREFIXES = [
  "how long does it take to beat",
  "how long does it take to finish",
  "how long does it take to complete",
  "how long to beat",
  "how long to finish",
  "how long to complete",
  "time to beat",
  "howlongtobeat",
  "hltb",
].map((phrase) => phrase.split(" "));
const SUFFIXES = ["how long to beat", "time to beat", "howlongtobeat", "hltb"].map((phrase) => phrase.split(" "));
// Everyday words ("football game length"), so what is left must name a game as exactly as a search without a phrase.
const WEAK_SUFFIXES = ["playtime", "play time", "game length"].map((phrase) => phrase.split(" "));
const OPERATOR_RX = /(?:^|\s)(?:site|inurl|intitle|intext|allintitle|allinurl|filetype|ext|lang|before|after|cache|related|define):/i;
const IMAGE_ID_RX = /^[a-z0-9]{1,40}$/i;
const SLUG_RX = /^[a-z0-9-]{1,120}$/;

let template = "";
let pluginFetch = null;
let pluginSign = null;
const settings = { clientId: "", clientSecret: "", bareMatch: true, showImage: true };

const clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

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

const _sign = (url, sign) => {
  if (!url || typeof sign !== "function") return "";
  try {
    const signed = sign(url);
    return typeof signed === "string" ? signed : "";
  } catch {
    return "";
  }
};

// ---------------------------------------------------------------- query parsing

const _startsWith = (keys, phrase, at = 0) => phrase.every((token, i) => keys[at + i] === token);

const _trimTerm = (text) => {
  const term = text.replace(/^[\s:,-]+|[\s:,-]+$/g, "");
  if (term.length < 2 || term.length > MAX_TERM) return null;
  if (term.split(" ").length > MAX_TERM_WORDS || !/\p{L}/u.test(term)) return null;
  return term;
};

/**
 * The game title to look up and whether a phrase asked for its times outright, or null.
 * Forms: "<title>" (bare, when enabled), "how long to beat <title>", "<title> hltb" and the like.
 * "<title> playtime" also gives the whole search, because "poppy playtime" is a title itself.
 */
const _parseQuery = (query) => {
  if (typeof query !== "string" || query.length > MAX_INPUT) return null;
  if (!settings.clientId || !settings.clientSecret) return null;
  let text = query.replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
  text = text.replace(/[?!.]+$/, "").trim();
  if (text.length < 2 || text.startsWith("!")) return null;
  if (OPERATOR_RX.test(text) || /:\/\/|(?:^|\s)www\./i.test(text)) return null;
  const tokens = text.split(" ");
  if (tokens.length > MAX_TERM_WORDS + 6) return null;
  const keys = tokens.map((token) => token.toLowerCase().replace(/[:,]+$/, ""));

  let term = null;
  let keyword = false;
  for (const phrase of PREFIXES) {
    if (phrase.length <= keys.length && _startsWith(keys, phrase)) {
      term = tokens.slice(phrase.length).join(" ");
      keyword = true;
      break;
    }
  }
  if (!keyword) {
    for (const phrase of SUFFIXES) {
      if (phrase.length <= keys.length && _startsWith(keys, phrase, keys.length - phrase.length)) {
        term = tokens.slice(0, keys.length - phrase.length).join(" ");
        keyword = true;
        break;
      }
    }
  }
  let whole = null;
  if (!keyword) {
    for (const phrase of WEAK_SUFFIXES) {
      if (phrase.length <= keys.length && _startsWith(keys, phrase, keys.length - phrase.length)) {
        term = tokens.slice(0, keys.length - phrase.length).join(" ");
        if (settings.bareMatch) whole = _trimTerm(text);
        break;
      }
    }
  }
  if (term === null) {
    if (!settings.bareMatch) return null;
    term = text;
  }
  term = _trimTerm(term);
  if (!term) return null;
  return whole ? { term, keyword, whole } : { term, keyword };
};

// ---------------------------------------------------------------- title matching

/** Words of a title for comparison: accents, case, apostrophes and punctuation are ignored. */
const _key = (text) => {
  let tokens = String(text ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['‘’`´]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  if (tokens.length > 1 && ARTICLES.has(tokens[0])) tokens = tokens.slice(1);
  return { tokens, folded: tokens.map((token) => ROMAN.get(token) ?? token) };
};

/** 2 when two keys are the same words (spaces aside), 1 when only Roman numerals differ, 0 otherwise. */
const _same = (a, b) => {
  if (!a.tokens.length || !b.tokens.length) return 0;
  if (a.tokens.join(" ") === b.tokens.join(" ") || a.tokens.join("") === b.tokens.join("")) return 2;
  if (a.folded.join("") === b.folded.join("")) return 1;
  return 0;
};

/** "Batman: Arkham Knight" → { main: "Batman", sub: "Arkham Knight" }; null without a subtitle. */
const _split = (name) => {
  const match = /^(.+?)(?::\s+|\s+[-–—]\s+)(.+)$/.exec(String(name ?? ""));
  return match ? { main: match[1], sub: match[2] } : null;
};

const _isSuffix = (query, title) => {
  const q = query.folded;
  const t = title.folded;
  if (q.length > t.length) return false;
  const offset = t.length - q.length;
  return q.every((token, i) => t[offset + i] === token);
};

const _isNumber = (token) => /^\d+$/.test(token) || ROMAN.has(token);

/** How many of a key's words say which game is meant: not "of" or "the", not "chapter", not a number. */
const _contentWords = (key) =>
  key.tokens.filter((token) => !STOP_WORDS.has(token) && !NUMBERING_WORDS.has(token) && !_isNumber(token)).length;

const EXACT_SCORE = 2;
const LOOSE_SCORE = 20;

/**
 * How well a game's names answer the search, lower is better; Infinity for no match. In order: the
 * name or an alternative name (below EXACT_SCORE), the name before its subtitle, the subtitle, for
 * phrase searches the name before an edition subtitle, the end of the name, and for phrase searches
 * of two words or more any name containing every word (LOOSE_SCORE).
 */
const _score = (query, game, keyword) => {
  let best = Infinity;
  const consider = (tier, text) => {
    const same = _same(query, _key(text));
    if (same) best = Math.min(best, tier * 2 + (same === 2 ? 0 : 1));
  };
  const name = _key(game.name);
  // A name and an alternative name are as good as each other, so submitted times decide between them.
  consider(0, game.name);
  for (const alt of game.alts) consider(0, alt);
  const parts = _split(game.name);
  const multi = query.tokens.length >= 2;
  const addon = ADDON_TYPES.has(game.type);
  // Part of a name must carry words of its own: "in the dark" and "chapter 2" name no game.
  const content = _contentWords(query);
  const partial = content >= (keyword ? 1 : 2);
  if (parts) {
    const main = _key(parts.main);
    const sub = _key(parts.sub);
    // "FIFA 23: Legacy Edition" is a release of FIFA 23, so neither half of its name names a game.
    const edition = sub.tokens.some((token) => EDITION_WORDS.has(token));
    if (!edition && !addon && (multi || keyword || query.tokens.some((token) => /\d/.test(token)))) consider(2, parts.main);
    if (!edition && partial && (multi || keyword)) consider(3, parts.sub);
    // With a phrase, the edition may stand in for the game: "hltb halo" finds the Master Chief Collection.
    if (edition && keyword && !addon) consider(4, parts.main);
    if (!edition && partial && query.tokens.length >= 3 && _isSuffix(query, name)) best = Math.min(best, 16);
    // An add-on only contains the search when the search has a word of the add-on's own.
    const own = !addon || query.folded.some((token) => !main.folded.includes(token));
    if (keyword && multi && partial && own && query.folded.every((token) => name.folded.includes(token))) best = Math.min(best, LOOSE_SCORE);
  } else {
    if (partial && query.tokens.length >= 3 && _isSuffix(query, name)) best = Math.min(best, 16);
    if (keyword && multi && partial && query.folded.every((token) => name.folded.includes(token))) best = Math.min(best, LOOSE_SCORE);
  }
  return best;
};

const _hasTimes = (times) => Boolean(times && (times.hastily || times.normally || times.completely));

/** The times without ones that can't be right next to the others. */
const _sane = (times) => {
  if (!times) return null;
  let { hastily, normally, completely } = times;
  if (hastily && normally && hastily > normally * MAX_RUSH_RATIO) hastily = 0;
  if (normally && completely && normally > completely * MAX_RUSH_RATIO) normally = 0;
  const base = normally || hastily;
  if (completely && base && completely > base * MAX_COMPLETE_RATIO) completely = 0;
  return { ...times, hastily, normally, completely };
};

/** The game a search names, with its times, or null. */
const _pick = (term, keyword, games) => {
  const query = _key(term);
  if (!query.tokens.length || !Array.isArray(games)) return null;
  // "spider-man" is one word to whoever typed it, so words are counted by spaces here, and
  // "the weather" is one word too, because the article is ignored when names are compared.
  const typed = String(term).trim().toLowerCase().split(/\s+/);
  const words = typed.length > 1 && ARTICLES.has(typed[0]) ? typed.length - 1 : typed.length;
  const minCount = keyword ? MIN_COUNT_KEYWORD : words === 1 ? MIN_COUNT_SINGLE_WORD : MIN_COUNT_BARE;
  let ranked = games
    .map((game, index) => ({ game, index, score: _score(query, game, keyword) }))
    .filter(({ game, score }) => Number.isFinite(score) && !SKIPPED_TYPES.has(game.type))
    .sort((a, b) => a.score - b.score || (b.game.times?.count ?? 0) - (a.game.times?.count ?? 0) || a.index - b.index);
  // A game with exactly this name is the one meant. Without times it shows nothing, not a longer-named game.
  if (ranked.length && ranked[0].score < EXACT_SCORE) ranked = ranked.filter(({ score }) => score < EXACT_SCORE);
  for (const { game, score } of ranked) {
    const times = _sane(game.times);
    if (!_hasTimes(times)) continue;
    if ((times.count ?? 0) < (score >= LOOSE_SCORE ? Math.max(minCount, MIN_COUNT_LOOSE) : minCount)) continue;
    return { ...game, times };
  }
  return null;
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

const _useCache = (ctx, namespace, ttl) => {
  try {
    if (typeof ctx?.useCache !== "function") return null;
    const cache = ctx.useCache(namespace, ttl);
    return cache && typeof cache.get === "function" && typeof cache.set === "function" ? cache : null;
  } catch {
    return null;
  }
};

let store = _makeStore(null);
const inflight = new Map();
const budget = { start: 0, used: 0 };
const gate = { next: 0, waiting: 0 };
const health = { failures: 0, since: 0, pausedUntil: 0 };
// generation changes with the credentials, so an answer for old ones is never kept.
const auth = { token: "", expires: 0, pending: null, badUntil: 0, generation: 0 };

const _takeBudget = () => {
  const now = clock.now();
  if (now - budget.start >= 60_000) {
    budget.start = now;
    budget.used = 0;
  }
  if (budget.used >= LOOKUP_BUDGET_PER_MINUTE) return false;
  budget.used += 1;
  return true;
};

/** Waits for this request's turn with IGDB. False when the queue is full or the turn comes too late. */
const _gate = async (deadline) => {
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

const _failed = () => {
  const now = clock.now();
  if (now - health.since > PAUSE_WINDOW_MS) {
    health.since = now;
    health.failures = 0;
  }
  health.failures += 1;
  if (health.failures >= PAUSE_FAILURES) {
    health.pausedUntil = now + PAUSE_MS;
    health.failures = 0;
  }
};

class CutShort extends Error {}

/**
 * Runs one request with a timeout that ends by the deadline, and gives its status and, when it is
 * ok, its JSON. The body is read inside the timeout, because a server can send headers and then
 * stall. A deadline cut is no server failure.
 */
const _request = async (url, options, fetcher, deadline) => {
  const left = deadline - clock.now();
  if (left < MIN_REQUEST_MS / 2) throw new CutShort("deadline");
  const ms = Math.min(REQUEST_TIMEOUT_MS, left);
  try {
    return await _withTimeout(ms, async (signal) => {
      const response = await fetcher(url, { ...options, signal });
      if (!response) throw new Error("no response");
      if (response.ok) return { status: response.status, ok: true, data: await response.json() };
      try {
        await response.body?.cancel?.();
      } catch {
        // Nothing to release.
      }
      return { status: response.status, ok: false, data: null };
    });
  } catch (error) {
    if (error?.message === "timeout" && ms < REQUEST_TIMEOUT_MS) throw new CutShort("deadline");
    _failed();
    throw error;
  }
};

// ---------------------------------------------------------------- IGDB

/** An app access token from Twitch, cached until shortly before it expires. */
const _token = async (fetcher, deadline) => {
  if (auth.token && auth.expires > clock.now()) return auth.token;
  if (auth.badUntil > clock.now()) throw new Error("credentials rejected");
  if (auth.pending) return auth.pending;
  const generation = auth.generation;
  const current = () => {
    if (generation !== auth.generation) throw new Error("credentials changed");
  };
  const pending = (async () => {
    const body = new URLSearchParams({
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      grant_type: "client_credentials",
    }).toString();
    const response = await _request(
      TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": USER_AGENT },
        body,
      },
      fetcher,
      deadline,
    );
    current();
    if (response.status === 400 || response.status === 401 || response.status === 403) {
      auth.badUntil = clock.now() + BAD_AUTH_MS;
      throw new Error("credentials rejected");
    }
    if (!response.ok) {
      _failed();
      throw new Error(`token status ${response.status}`);
    }
    const data = response.data;
    const token = typeof data?.access_token === "string" ? data.access_token : "";
    const life = Number(data?.expires_in) * 1000;
    if (!token || !Number.isFinite(life) || life <= 0) {
      _failed();
      throw new Error("bad token");
    }
    auth.token = token;
    auth.expires = clock.now() + Math.max(60_000, Math.min(life, TOKEN_MAX_MS) - TOKEN_MARGIN_MS);
    return token;
  })();
  auth.pending = pending;
  try {
    return await pending;
  } finally {
    if (auth.pending === pending) auth.pending = null;
  }
};

/** POSTs an Apicalypse query to an IGDB endpoint. Gets a new token once if the old one is refused. */
const _igdb = async (endpoint, body, fetcher, deadline) => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await _token(fetcher, deadline);
    if (!(await _gate(deadline))) throw new CutShort("gate");
    const response = await _request(
      `${API_URL}/${endpoint}`,
      {
        method: "POST",
        headers: {
          "Client-ID": settings.clientId,
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "text/plain",
          "User-Agent": USER_AGENT,
        },
        body,
      },
      fetcher,
      deadline,
    );
    if (response.status === 401 && attempt === 0) {
      if (auth.token === token) {
        auth.token = "";
        auth.expires = 0;
      }
      continue;
    }
    if (!response.ok) {
      _failed();
      throw new Error(`igdb status ${response.status}`);
    }
    if (!Array.isArray(response.data)) {
      _failed();
      throw new Error("bad answer");
    }
    return response.data;
  }
  throw new Error("token refused");
};

/**
 * A search term inside Apicalypse quotes, in lower case. Quotes and backslashes can't be escaped
 * reliably, so they go. This is what IGDB is sent and what the answer is cached under, so one
 * spelling's answer is never served for another.
 */
const _quoted = (term) =>
  `"${String(term).replace(/["\\]/g, " ").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().toLowerCase()}"`;

const _text = (value) => (typeof value === "string" ? value.trim() : "");

const _seconds = (value) => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0);

const _year = (value) => {
  if (!Number.isFinite(value)) return null;
  const year = new Date(value * 1000).getUTCFullYear();
  return year >= 1950 && year <= 2100 ? year : null;
};

const _gameUrl = (raw, slug) => {
  const url = _text(raw);
  if (url.startsWith(GAME_URL) && SLUG_RX.test(url.slice(GAME_URL.length))) return url;
  return SLUG_RX.test(_text(slug)) ? `${GAME_URL}${slug}` : "";
};

/** Keeps the parts of a game the card needs, in a shape that survives JSON for the shared cache. */
const _trimGame = (raw) => {
  const name = _text(raw?.name);
  if (!Number.isInteger(raw?.id) || !name) return null;
  const imageId = _text(raw.cover?.image_id);
  return {
    id: raw.id,
    name,
    alts: (Array.isArray(raw.alternative_names) ? raw.alternative_names : []).map((alt) => _text(alt?.name)).filter(Boolean).slice(0, 20),
    year: _year(raw.first_release_date),
    type: Number.isInteger(raw.game_type) ? raw.game_type : Number.isInteger(raw.game_type?.id) ? raw.game_type.id : null,
    image: IMAGE_ID_RX.test(imageId) ? imageId : "",
    url: _gameUrl(raw.url, raw.slug),
    times: null,
  };
};

const _trimTimes = (raw) => ({
  hastily: _seconds(raw?.hastily),
  normally: _seconds(raw?.normally),
  completely: _seconds(raw?.completely),
  count: Number.isFinite(raw?.count) && raw.count > 0 ? Math.round(raw.count) : 0,
});

/** IGDB's games for a term, each with its times when IGDB has some. */
const _fetchGames = async (term, fetcher, deadline) => {
  const games = (
    await _igdb("games", `search ${_quoted(term)}; fields ${GAME_FIELDS}; limit ${SEARCH_LIMIT};`, fetcher, deadline)
  )
    .map(_trimGame)
    .filter(Boolean);
  if (!games.length) return [];
  const ids = games.map((game) => game.id).join(",");
  const times = await _igdb(
    "game_time_to_beats",
    `fields game_id,hastily,normally,completely,count; where game_id = (${ids}); limit ${SEARCH_LIMIT * 2};`,
    fetcher,
    deadline,
  );
  const byGame = new Map();
  for (const row of times) if (Number.isInteger(row?.game_id) && !byGame.has(row.game_id)) byGame.set(row.game_id, _trimTimes(row));
  for (const game of games) game.times = byGame.get(game.id) ?? null;
  return games;
};

/**
 * Games for a search term, cached. The match is made afterwards, so bare and keyword searches share
 * the entry. An empty list when IGDB has none; undefined when the lookup failed, was paused or is
 * over budget, which is not cached.
 */
const _lookup = async (term, fetcher, deadline) => {
  const key = _hash(`games|v${CACHE_VERSION}|${_quoted(term)}`);
  const hit = await store.get(key);
  if (hit) return hit.value;
  if (inflight.has(key)) return inflight.get(key);
  if (health.pausedUntil > clock.now() || auth.badUntil > clock.now()) return undefined;
  if (!_takeBudget()) return undefined;
  const pending = (async () => {
    try {
      const games = await _fetchGames(term, fetcher, deadline);
      await store.set(key, games, games.length ? HIT_CACHE_MS : MISS_CACHE_MS);
      return games;
    } catch {
      return undefined;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, pending);
  return pending;
};

// ---------------------------------------------------------------- rendering

/** "8.5 hr", "45 min": half hours from an hour up, five minutes below. */
const _duration = (seconds, locale) => {
  if (!seconds) return "";
  if (seconds < 3600 - 150) {
    const minutes = Math.max(5, Math.round(seconds / 300) * 5);
    return new Intl.NumberFormat(locale, { style: "unit", unit: "minute", unitDisplay: "short" }).format(minutes);
  }
  const hours = Math.round(seconds / 1800) / 2;
  return new Intl.NumberFormat(locale, { style: "unit", unit: "hour", unitDisplay: "short", maximumFractionDigits: 1 }).format(hours);
};

const TIME_ROWS = [
  ["main", "hastily"],
  ["extra", "normally"],
  ["complete", "completely"],
];

const _renderGame = (game, locale, sign) => {
  const cover = settings.showImage && game.image ? _sign(`${COVER_URL}/${game.image}.jpg`, sign) : "";
  const url = game.url || GAME_URL;
  const times = TIME_ROWS.map(([kind, field]) => {
    const seconds = game.times[field];
    const value = seconds
      ? _esc(_duration(seconds, locale))
      : `<span aria-hidden="true">–</span><span class="ttb-sr">${_esc(_t("noTime", undefined, locale))}</span>`;
    return (
      `<div class="ttb-time" data-ttb-time="${kind}">` +
      `<dt class="ttb-label">${_esc(_t(`labels.${kind}`, undefined, locale))}</dt>` +
      `<dd class="ttb-value" data-ttb-seconds="${seconds}">${value}</dd></div>`
    );
  }).join("");
  const count = new Intl.NumberFormat(locale).format(game.times.count);
  const html = _render({
    id: _esc(game.id),
    url: _esc(url),
    name: _esc(game.name),
    cover: cover
      ? `<img class="ttb-cover" src="${_esc(cover)}" alt="${_esc(_t("coverAlt", { name: game.name }, locale))}" width="72" height="96" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-ttb-cover>`
      : "",
    meta: game.year ? `<span class="ttb-year" data-ttb-year>${_esc(game.year)}</span>` : "",
    times,
    count: game.times.count
      ? `<span class="ttb-count" data-ttb-count="${game.times.count}">${_esc(_t("submissions", { count }, locale))}</span>`
      : "",
    source: _esc(_t("source", undefined, locale)),
  });
  return { title: game.name, html };
};

// ---------------------------------------------------------------- slot

export const slot = {
  id: "time-to-beat",
  name: "Time to Beat",
  description:
    "Shows how long a game takes to beat (main story, main story plus extras, and 100%) when a search names a game, using IGDB data.",
  isClientExposed: false,
  supportsNojs: true,
  position: "knowledge-panel",
  slotPositions: ["knowledge-panel", "above-sidebar", "below-sidebar", "at-a-glance", "above-results"],

  settingsSchema: [
    {
      key: "clientId",
      label: "Twitch client ID",
      type: "password",
      secret: true,
      default: "",
      description:
        "IGDB's data comes through Twitch. Register an application at dev.twitch.tv/console (client type Confidential) and paste its client ID here. Nothing is looked up until both fields are set.",
    },
    {
      key: "clientSecret",
      label: "Twitch client secret",
      type: "password",
      secret: true,
      default: "",
      description: "The same application's client secret. It stays on your degoog server.",
    },
    {
      key: "bareMatch",
      label: "Match game titles on their own",
      type: "toggle",
      default: "true",
      description:
        "Show times when the whole search is a game title, such as \"hollow knight\". Turn off to need a phrase such as \"how long to beat\" or \"hltb\".",
    },
    {
      key: "showImage",
      label: "Show cover art",
      type: "toggle",
      default: "true",
      description: "Show the game's cover. Covers are loaded through degoog's image proxy.",
    },
  ],

  init(ctx) {
    template = ctx?.template || "";
    pluginFetch = typeof ctx?.fetch === "function" ? ctx.fetch : null;
    pluginSign = typeof ctx?.signProxyUrl === "function" ? ctx.signProxyUrl : null;
    store = _makeStore(_useCache(ctx, "ext:time-to-beat:games", HIT_CACHE_MS));
  },

  configure(next) {
    const clientId = String(next?.clientId ?? "").trim();
    const clientSecret = String(next?.clientSecret ?? "").trim();
    if (clientId !== settings.clientId || clientSecret !== settings.clientSecret) {
      auth.token = "";
      auth.expires = 0;
      auth.pending = null;
      auth.badUntil = 0;
      auth.generation += 1;
    }
    settings.clientId = clientId;
    settings.clientSecret = clientSecret;
    settings.bareMatch = _flag(next?.bareMatch, true);
    settings.showImage = _flag(next?.showImage, true);
  },

  trigger(query) {
    return _parseQuery(query) !== null;
  },

  async execute(query, context) {
    const empty = { title: "", html: "" };
    const deadline = clock.now() + EXECUTE_BUDGET_MS;
    const parsed = _parseQuery(query);
    if (!parsed) return empty;
    const fetcher = typeof context?.fetch === "function" ? context.fetch : pluginFetch;
    if (typeof fetcher !== "function") return empty;
    const sign = typeof context?.signProxyUrl === "function" ? context.signProxyUrl : pluginSign;
    try {
      const games = await _lookup(parsed.term, fetcher, deadline);
      if (!games) return empty;
      // "poppy playtime" is a title before it is a question about a game called Poppy.
      const game = (parsed.whole ? _pick(parsed.whole, false, games) : null) ?? _pick(parsed.term, parsed.keyword, games);
      if (!game) return empty;
      return _renderGame(game, _safeLocale(context?.locale), sign);
    } catch {
      return empty;
    }
  },
};

export const _internals = {
  parseQuery: _parseQuery,
  key: _key,
  score: _score,
  pick: _pick,
  duration: _duration,
  quoted: _quoted,
  trimGame: _trimGame,
  settings: () => settings,
  health: () => ({ ...health }),
  budgetPerMinute: LOOKUP_BUDGET_PER_MINUTE,
  sane: _sane,
  minCountSingleWord: MIN_COUNT_SINGLE_WORD,
  userAgent: USER_AGENT,
  setClock: (next) => Object.assign(clock, next),
  clearCaches: () => {
    store.clear();
    inflight.clear();
    budget.start = 0;
    budget.used = 0;
    gate.next = 0;
    gate.waiting = 0;
    Object.assign(health, { failures: 0, since: 0, pausedUntil: 0 });
    Object.assign(auth, { token: "", expires: 0, pending: null, badUntil: 0, generation: auth.generation + 1 });
  },
};

export default { slot };
