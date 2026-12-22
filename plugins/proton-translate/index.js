import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const NS = "ptr";
const VERSION = "1.0.0";
const USER_AGENT = `degoog-proton-translate/${VERSION} (+https://github.com/EthanC/degoog-extensions)`;
const API_URL = "https://translate-api.proton.me/v1/translate";

const DEFAULT_MAX_CHARS = 500;
const MIN_MAX_CHARS = 20;
const MAX_MAX_CHARS = 5000;
const DEFAULT_DAILY_CHARS = 100_000;
const MAX_DAILY_CHARS = 1_000_000_000;
// Room a search gets for the words around the text ("translate … from brazilian portuguese to …").
const GRAMMAR_ROOM = 120;
const MAX_WEAK_WORDS = 8;
const MAX_OUTPUT = 20_000;

// How long the slot waits for the translation before it paints a card that script.js fills in.
const PAINT_WAIT_MS = 1200;
// Without a script to fill it in, the card waits as long as degoog's 10 s slot timeout allows.
const WAIT_MS = 8500;
// Proton usually answers within a second, but took up to nine in tests.
const REQUEST_TIMEOUT_MS = 15_000;
const JOB_BUDGET_MS = 22_000;
const MIN_REQUEST_MS = 1500;
const RETRY_WAIT_MS = 700;
const CACHE_MS = 3600 * 1000;
const CACHE_VERSION = 1;
const LOCAL_CACHE_LIMIT = 500;
const BUDGET_CACHE_MS = 48 * 3600 * 1000;
// A failed request is not billed, but the same one is not sent again straight away.
const FAILURE_MS = 30_000;
const FAILURE_LIMIT = 200;
// Translations sent to Proton per minute: for all visitors together, and for one visitor.
const REQUESTS_PER_MINUTE = 30;
const VISITOR_PER_MINUTE = 8;
const VISITOR_LIMIT = 2000;
const MAX_ACTIVE = 4;
// Three server failures within a minute pause translations for five minutes.
const PAUSE_MS = 5 * 60 * 1000;
const PAUSE_FAILURES = 3;
const PAUSE_WINDOW_MS = 60_000;
// A rejected key, an account without access or without credit is not tried again for ten minutes,
// or until the key changes.
const ACCOUNT_PAUSE_MS = 10 * 60 * 1000;
const RATE_PAUSE_MS = 20_000;
const TOKEN_TTL_MS = 6 * 3600 * 1000;
const BODY_LIMIT = 64 * 1024;
const NAME_CACHE_LIMIT = 30;

// Proton's languages (GET /v1/languages, 2026-12) with its English names, then other names people type.
const LANGUAGES = [
  ["af", "Afrikaans"],
  ["sq", "Albanian"],
  ["am", "Amharic"],
  ["ar", "Arabic"],
  ["hy", "Armenian"],
  ["az", "Azerbaijani", "azeri"],
  ["bn", "Bangla", "bengali"],
  ["eu", "Basque"],
  ["be", "Belarusian"],
  ["bs", "Bosnian"],
  ["pt-BR", "Brazilian Portuguese", "portuguese brazil", "portuguese brazilian"],
  ["en-GB", "British English", "english uk", "uk english"],
  ["bg", "Bulgarian"],
  ["my", "Burmese", "myanmar"],
  ["ca", "Catalan"],
  ["zh-Hans", "Chinese (Simplified)", "chinese", "simplified chinese", "mandarin", "mandarin chinese"],
  ["zh-Hant", "Chinese (Traditional)", "traditional chinese"],
  ["hr", "Croatian"],
  ["cs", "Czech"],
  ["da", "Danish"],
  ["nl", "Dutch", "nederlands", "flemish"],
  ["en", "English"],
  ["et", "Estonian"],
  ["tl", "Filipino", "tagalog"],
  ["fi", "Finnish"],
  ["fr", "French", "francais"],
  ["gl", "Galician"],
  ["ka", "Georgian"],
  ["de", "German", "deutsch"],
  ["el", "Greek"],
  ["gu", "Gujarati"],
  ["he", "Hebrew"],
  ["hi", "Hindi"],
  ["hu", "Hungarian"],
  ["is", "Icelandic"],
  ["id", "Indonesian"],
  ["ga", "Irish", "irish gaelic", "gaeilge"],
  ["it", "Italian", "italiano"],
  ["ja", "Japanese"],
  ["kn", "Kannada"],
  ["kk", "Kazakh"],
  ["km", "Khmer", "cambodian"],
  ["ko", "Korean"],
  ["lv", "Latvian"],
  ["lt", "Lithuanian"],
  ["mk", "Macedonian"],
  ["ms", "Malay", "malaysian"],
  ["ml", "Malayalam"],
  ["mr", "Marathi"],
  ["mn", "Mongolian"],
  ["ne", "Nepali", "nepalese"],
  ["no", "Norwegian"],
  ["ps", "Pashto"],
  ["fa", "Persian", "farsi"],
  ["pl", "Polish"],
  ["pt", "Portuguese", "portugues"],
  ["pa", "Punjabi", "panjabi"],
  ["ro", "Romanian"],
  ["ru", "Russian"],
  ["sr", "Serbian"],
  ["si", "Sinhala", "sinhalese"],
  ["sk", "Slovak", "slovakian"],
  ["sl", "Slovenian", "slovene"],
  ["es", "Spanish", "espanol", "castilian"],
  ["sw", "Swahili", "kiswahili"],
  ["sv", "Swedish"],
  ["ta", "Tamil"],
  ["te", "Telugu"],
  ["th", "Thai"],
  ["tr", "Turkish"],
  ["uk", "Ukrainian"],
  ["ur", "Urdu"],
  ["uz", "Uzbek"],
  ["vi", "Vietnamese"],
  ["cy", "Welsh"],
];

const CODES = LANGUAGES.map(([code]) => code);
const CODE_BY_LOWER = new Map(CODES.map((code) => [code.toLowerCase(), code]));
// Browser language tags Proton names differently.
const LOCALE_ALIASES = new Map([
  ["nb", "no"],
  ["nn", "no"],
  ["fil", "tl"],
  ["iw", "he"],
  ["in", "id"],
  ["cmn", "zh"],
]);
const TRADITIONAL_PARTS = new Set(["hant", "tw", "hk", "mo"]);
const LANGUAGE_WORDS = 3;

const _fold = (text) =>
  String(text ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

const _langKey = (name) =>
  _fold(name)
    .replace(/[()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const LANGUAGE_BY_NAME = new Map();
for (const [code, ...names] of LANGUAGES) for (const name of names) LANGUAGE_BY_NAME.set(_langKey(name), code);

const TO_WORDS = new Set(["to", "into", "in"]);
const PAIR_WORDS = new Set(["to", "into"]);
const LONE = new Set(["translate", "translator", "proton translate", "proton translator"]);
const LEAD_KEYWORDS = new Set(["translate", "translator", "translation"]);
const TRAIL_KEYWORDS = new Set(["translate", "translator", "translation", "translations"]);
const SAY_PREFIXES = [
  "how do you say",
  "how do i say",
  "how do we say",
  "how would you say",
  "how can i say",
  "how to say",
].map((phrase) => phrase.split(" "));
const WHAT_PREFIXES = ["what is", "whats"].map((phrase) => phrase.split(" "));
// "translate app" or "translate this" asks about translating, so it opens the translator instead of
// translating the word. With a language ("translate file to spanish") the word is the text.
const TOOL_WORDS = new Set([
  "app", "apps", "api", "extension", "extensions", "addon", "plugin", "website", "websites", "site", "page", "webpage",
  "pdf", "document", "documents", "doc", "file", "files", "online", "tool", "tools", "software", "service", "services",
  "google", "deepl", "bing", "proton", "lumo", "image", "images", "photo", "picture", "camera", "voice", "audio",
  "video", "subtitles", "text", "this", "free", "download", "a", "an", "the",
]);
const OPERATOR_RX = /(?:^|\s)(?:site|inurl|intitle|intext|allintitle|allinurl|filetype|ext|lang|before|after|cache|related|define):/i;
const URL_RX = /^(?:https?:\/\/|www\.)\S+$/i;
const QUOTES = [
  ['"', '"'],
  ["“", "”"],
  ["„", "“"],
  ["«", "»"],
];
// Stands in for a quoted phrase while the words around it are read.
const QUOTED = "\u0000";

const REASON_KEYS = { unavailable: "unavailable", busy: "busy", limit: "limit", tooLong: "tooLong", slow: "slow" };
// Messages script.js shows. They are rendered here so they follow the request's locale.
const CLIENT_MESSAGES = [
  ["unavailable", "status.unavailable"],
  ["busy", "status.busy"],
  ["limit", "status.limit"],
  ["toolong", "status.tooLong"],
  ["expired", "status.expired"],
  ["same", "status.same"],
  ["samestatic", "status.sameStatic"],
  ["detected", "labels.detected"],
  ["loading", "labels.loading"],
  ["copied", "labels.copied"],
  ["detect", "labels.detect"],
];

let template = "";
let pluginFetch = null;
let apiBase = "";
const SECRET = randomBytes(32);
const settings = {
  apiKey: "",
  // Why there is no usable key: "noKey", "badKey" (saved, but not something a key can be) or "".
  keyProblem: "noKey",
  defaultTarget: "auto",
  formality: "auto",
  maxChars: DEFAULT_MAX_CHARS,
  dailyChars: DEFAULT_DAILY_CHARS,
  bareMatch: false,
  interactive: true,
};

const clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
const waits = { paint: PAINT_WAIT_MS, full: WAIT_MS };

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

const _int = (value, fallback, min, max) => {
  const text = String(value ?? "").trim();
  const number = /^\d{1,12}$/.test(text) ? Number(text) : NaN;
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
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

/** The promise's value, or null when it has not settled within `ms`. The promise must never reject. */
const _within = (promise, ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });

const _safeLocale = (locale) => {
  const candidate = String(locale || "").trim();
  if (!candidate || candidate.length > 35) return "en";
  try {
    new Intl.NumberFormat(candidate);
    return candidate;
  } catch {
    return "en";
  }
};

// ---------------------------------------------------------------- languages

/** Proton's spelling of a language code, or null when it has no such language. */
const _canonCode = (code) => (typeof code === "string" ? CODE_BY_LOWER.get(code.trim().toLowerCase()) ?? null : null);

/** The language a browser locale such as "pt-BR", "zh-TW" or "nb-NO" reads, or null. */
const _fromLocale = (locale) => {
  const tag = String(locale ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!tag) return null;
  if (CODE_BY_LOWER.has(tag)) return CODE_BY_LOWER.get(tag);
  const [first, ...rest] = tag.split("-");
  const language = LOCALE_ALIASES.get(first) ?? first;
  if (language === "zh") return rest.some((part) => TRADITIONAL_PARTS.has(part)) ? "zh-Hant" : "zh-Hans";
  return CODE_BY_LOWER.get(language) ?? null;
};

const _defaultTarget = (locale) => (settings.defaultTarget !== "auto" ? settings.defaultTarget : _fromLocale(locale) ?? "en");

/** Whether a text in `detected` is already in `target`: "en" and "en-GB" are, the two Chinese scripts are not. */
const _sameLanguage = (detected, target) => {
  if (!detected || !target) return false;
  if (detected === target) return true;
  const [a] = detected.split("-");
  const [b] = target.split("-");
  return a === b && a !== "zh";
};

const nameCache = new Map();

/** Language names in the visitor's language, and the codes in the order those names sort. */
const _names = (locale) => {
  const cached = nameCache.get(locale);
  if (cached) return cached;
  let display = null;
  if (!/^en(?:-|$)/i.test(locale)) {
    try {
      display = new Intl.DisplayNames(locale, { type: "language" });
    } catch {
      display = null;
    }
  }
  const names = new Map();
  for (const [code, english] of LANGUAGES) {
    let name = english;
    if (display) {
      try {
        const found = display.of(code);
        // An engine without the name answers with the code itself.
        if (found && found.toLowerCase() !== code.toLowerCase()) name = found.charAt(0).toLocaleUpperCase(locale) + found.slice(1);
      } catch {
        name = english;
      }
    }
    names.set(code, name);
  }
  let compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  try {
    compare = new Intl.Collator(locale).compare;
  } catch {
    // Code point order will do.
  }
  const order = [...names].sort((a, b) => compare(a[1], b[1])).map(([code]) => code);
  return _remember(nameCache, locale, { names, order }, NAME_CACHE_LIMIT);
};

// ---------------------------------------------------------------- query parsing

/** A word as the grammar reads it: no case, accents, apostrophes or punctuation around it. */
const _tokenKey = (token) =>
  _fold(token)
    .replace(/['‘’]/g, "")
    .replace(/^[([]+|[)\]?!.,;:]+$/g, "");

const _startsWith = (keys, phrase) => phrase.length < keys.length && phrase.every((token, i) => keys[i] === token);

/** The language named by the words ending just before `end`, longest name first. */
const _langBefore = (keys, end, min) => {
  for (let n = Math.min(LANGUAGE_WORDS, end - min); n >= 1; n -= 1) {
    const code = LANGUAGE_BY_NAME.get(keys.slice(end - n, end).join(" "));
    if (code) return { code, start: end - n };
  }
  return null;
};

/** The language named by the words starting at `at`, longest name first. */
const _langAt = (keys, at, end) => {
  for (let n = Math.min(LANGUAGE_WORDS, end - at); n >= 1; n -= 1) {
    const code = LANGUAGE_BY_NAME.get(keys.slice(at, at + n).join(" "));
    if (code) return { code, end: at + n };
  }
  return null;
};

/**
 * "… from german to english" at the end of a search: the languages, the word before the target and
 * where the clauses begin. A clause never starts before `min`.
 */
const _tail = (keys, min) => {
  let target = null;
  let source = null;
  let word = "";
  let at = keys.length;
  for (let pass = 0; pass < 2; pass += 1) {
    const lang = _langBefore(keys, at, min + 1);
    if (!lang) break;
    const connector = keys[lang.start - 1];
    if (TO_WORDS.has(connector) && !target) {
      target = lang.code;
      word = connector;
    } else if (connector === "from" && !source) {
      source = lang.code;
    } else {
      break;
    }
    at = lang.start - 1;
  }
  return { target, source, word, at };
};

const _empty = (source, target) => ({ kind: "empty", text: "", source: source ?? null, target: target ?? null, weak: false });

/**
 * A search that names languages but no text: "english to spanish", "translate to german",
 * "french translator". Every word must belong, so "english to spanish dictionary" is no match.
 */
const _parsePair = (keys) => {
  let from = 0;
  let to = keys.length;
  let lead = false;
  let keyword = false;
  if (LEAD_KEYWORDS.has(keys[0])) {
    from = 1;
    lead = true;
    keyword = true;
  } else if (to > 1 && TRAIL_KEYWORDS.has(keys[to - 1])) {
    to -= 1;
    keyword = true;
  }
  if (to <= from) return null;
  let at = from;
  const hasFrom = keys[at] === "from";
  if (hasFrom) at += 1;
  if (lead && !hasFrom && PAIR_WORDS.has(keys[at])) {
    const only = _langAt(keys, at + 1, to);
    return only && only.end === to ? _empty(null, only.code) : null;
  }
  const first = _langAt(keys, at, to);
  if (!first) return null;
  if (first.end === to) {
    if (hasFrom) return lead ? _empty(first.code, null) : null;
    return keyword ? _empty(null, first.code) : null;
  }
  const connected = PAIR_WORDS.has(keys[first.end]);
  if (!connected && (!keyword || hasFrom)) return null;
  const second = _langAt(keys, connected ? first.end + 1 : first.end, to);
  return second && second.end === to ? _empty(first.code, second.code) : null;
};

/**
 * What a search asks to translate, or null. `kind` is "translate" with a text, or "empty" for the
 * translator on its own. `source` and `target` are language codes or null, and `weak` marks the
 * forms without a word such as translate. It doesn't look at the API key: trigger and execute do.
 */
const _parseQuery = (query) => {
  if (typeof query !== "string") return null;
  if (query.length > settings.maxChars + GRAMMAR_ROOM) return null;
  const clean = query.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length < 2 || clean.startsWith("!") || OPERATOR_RX.test(clean)) return null;

  // A quoted phrase is the text, whatever words it holds: translate "to be or not to be" to german.
  let quoted = null;
  let line = clean;
  for (const [open, close] of QUOTES) {
    const start = clean.indexOf(open);
    if (start < 0) continue;
    const end = clean.lastIndexOf(close);
    if (end <= start) continue;
    const inner = clean.slice(start + 1, end).trim();
    const before = clean.slice(0, start);
    const after = clean.slice(end + 1);
    if (!inner || (before && !before.endsWith(" ")) || (after && !/^[\s?!.,;:]/.test(after))) continue;
    quoted = { inner, raw: clean.slice(start, end + 1) };
    line = `${before}${QUOTED}${after}`;
    break;
  }

  const tokens = line.split(" ");
  const keys = tokens.map((token) => (token.startsWith(QUOTED) ? QUOTED : _tokenKey(token)));
  const textOf = (from, to) => {
    if (to - from === 1 && keys[from] === QUOTED) return quoted.inner;
    return tokens
      .slice(from, to)
      .map((token) => (token.startsWith(QUOTED) ? token.replace(QUOTED, quoted.raw) : token))
      .join(" ");
  };
  const finish = (from, to, source, target, weak) => {
    const text = textOf(from, to).trim();
    if (!text || text.length > settings.maxChars) return null;
    if (!/\p{L}/u.test(text) || URL_RX.test(text)) return null;
    return { kind: "translate", text, source: source ?? null, target: target ?? null, weak };
  };

  if (LONE.has(keys.join(" "))) return _empty(null, null);
  const pair = _parsePair(keys);
  if (pair) return pair;

  if (keys[0] === "translate" && keys.length > 1) {
    const tail = _tail(keys, 1);
    if (tail.at <= 1) return _empty(tail.source, tail.target);
    if (!tail.target && !tail.source && keys.slice(1).every((key) => TOOL_WORDS.has(key))) return _empty(null, null);
    return finish(1, tail.at, tail.source, tail.target, false);
  }

  for (const phrase of SAY_PREFIXES) {
    if (!_startsWith(keys, phrase)) continue;
    const tail = _tail(keys, phrase.length + 1);
    return tail.target ? finish(phrase.length, tail.at, tail.source, tail.target, false) : null;
  }

  const tail = _tail(keys, 1);
  if (!tail.target) return null;
  // "bonjour translate to english". "google translate to english" asks for a translator, not for the word google.
  if (tail.at >= 2 && keys[tail.at - 1] === "translate") {
    if (keys.slice(0, tail.at - 1).every((key) => TOOL_WORDS.has(key))) return _empty(tail.source, tail.target);
    return finish(0, tail.at - 1, tail.source, tail.target, false);
  }
  if (!settings.bareMatch || tail.word !== "in" || tail.source) return null;
  let from = 0;
  for (const phrase of WHAT_PREFIXES) if (_startsWith(keys, phrase)) from = phrase.length;
  if (tail.at <= from || tail.at - from > MAX_WEAK_WORDS) return null;
  return finish(from, tail.at, null, tail.target, true);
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
          // A cache that is down only costs another request.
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
let budgetStore = _makeStore(null);
const inflight = new Map();
const failures = new Map();
const visitors = new Map();
const minute = { start: 0, used: 0 };
const day = { key: "", used: 0, loaded: false, loading: null };
const health = { failures: 0, since: 0, pausedUntil: 0 };
const rate = { until: 0 };
// generation changes with the key, so an answer for an old key never blocks a new one.
const account = { until: 0, detail: "", generation: 0 };
let active = 0;

const _dayKey = (now) => new Date(now).toISOString().slice(0, 10);

/** Characters as Proton bills them. */
const _count = (text) => Array.from(text).length;

/** Reads what was already spent today, so a restart doesn't hand out the day's budget again. */
const _loadDay = async () => {
  const today = _dayKey(clock.now());
  if (day.key !== today) Object.assign(day, { key: today, used: 0, loaded: false, loading: null });
  if (day.loaded) return;
  if (!day.loading) {
    day.loading = (async () => {
      const saved = await budgetStore.get(`day:${today}`);
      if (day.key !== today) return;
      const spent = Number(saved?.value);
      if (Number.isFinite(spent) && spent > 0) day.used += spent;
      day.loaded = true;
      day.loading = null;
    })();
  }
  await day.loading;
};

const _saveDay = () => {
  budgetStore.set(`day:${day.key}`, day.used, BUDGET_CACHE_MS).catch(() => {});
};

const _spend = (chars) => {
  day.used = Math.max(0, day.used + chars);
  _saveDay();
};

const _visitor = (tag) => {
  const now = clock.now();
  let entry = visitors.get(tag);
  if (!entry || now - entry.start >= 60_000) entry = _remember(visitors, tag, { start: now, used: 0 }, VISITOR_LIMIT);
  return entry;
};

/** Why a new request to Proton may not go out now, or null after counting it against the budgets. */
const _admit = (chars, visitor) => {
  const now = clock.now();
  if (account.until > now) return { reason: "unavailable", detail: account.detail };
  if (health.pausedUntil > now) return { reason: "unavailable" };
  if (rate.until > now || active >= MAX_ACTIVE) return { reason: "busy" };
  if (settings.dailyChars > 0 && day.used + chars > settings.dailyChars) return { reason: "limit" };
  if (now - minute.start >= 60_000) Object.assign(minute, { start: now, used: 0 });
  if (minute.used >= REQUESTS_PER_MINUTE) return { reason: "busy" };
  const entry = visitor ? _visitor(visitor) : null;
  if (entry && entry.used >= VISITOR_PER_MINUTE) return { reason: "busy" };
  minute.used += 1;
  if (entry) entry.used += 1;
  _spend(chars);
  return null;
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

/** Stops requests for a while after Proton refused the key or the account. No search text is logged. */
const _refuse = (detail, generation) => {
  if (generation !== account.generation) return;
  if (account.until <= clock.now()) console.warn(`[proton-translate] Proton refused the request (${detail}). Translations are paused for ten minutes.`);
  account.until = clock.now() + ACCOUNT_PAUSE_MS;
  account.detail = detail;
};

class CutShort extends Error {}

/**
 * Runs one request with a timeout that ends by the deadline, and gives its status and, when it is
 * ok, its JSON. The body is read inside the timeout, because a server can send headers and then
 * stall. A deadline cut is no server failure.
 */
const _request = async (url, options, fetcher, deadline) => {
  const left = deadline - clock.now();
  if (left < MIN_REQUEST_MS) throw new CutShort("deadline");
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
    throw error;
  }
};

// ---------------------------------------------------------------- Proton Translate

/**
 * Sends one text to Proton. Only the text and the language codes leave the server. A request that
 * hit a rate limit or a server error is tried once more, which Proton never bills.
 */
const _callApi = async (request, fetcher, deadline) => {
  const generation = account.generation;
  const body = { texts: [request.text], target: request.target };
  if (request.source) body.source = request.source;
  if (settings.formality !== "auto") body.formality = settings.formality;
  const options = {
    method: "POST",
    headers: {
      Authorization: `Bearer ${settings.apiKey}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify(body),
  };
  const retry = async (attempt) => {
    if (attempt > 0 || deadline - clock.now() < RETRY_WAIT_MS + MIN_REQUEST_MS) return false;
    await clock.sleep(RETRY_WAIT_MS);
    return true;
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response;
    try {
      response = await _request(API_URL, options, fetcher, deadline);
    } catch (error) {
      if (error instanceof CutShort) return { ok: false, reason: "unavailable" };
      if (await retry(attempt)) continue;
      _failed();
      return { ok: false, reason: "unavailable" };
    }
    if (response.ok) {
      const entry = response.data?.translations?.[0];
      if (typeof entry?.text !== "string" || !entry.text.trim()) {
        _failed();
        return { ok: false, reason: "unavailable" };
      }
      return {
        ok: true,
        text: entry.text.slice(0, MAX_OUTPUT),
        source: _canonCode(entry.source),
        characters: Number(response.data?.usage?.characters),
      };
    }
    const { status } = response;
    if (status === 401 || status === 402 || status === 403) {
      const detail = status === 401 ? "key" : status === 402 ? "credit" : "access";
      _refuse(detail, generation);
      return { ok: false, reason: "unavailable", detail };
    }
    if (status === 413) return { ok: false, reason: "tooLong" };
    // Proton refuses the request itself, so sending it again changes nothing.
    if (status === 400) return { ok: false, reason: "unavailable", keep: true };
    if (await retry(attempt)) continue;
    if (status === 429) {
      rate.until = clock.now() + RATE_PAUSE_MS;
      return { ok: false, reason: "busy" };
    }
    _failed();
    return { ok: false, reason: "unavailable" };
  }
  return { ok: false, reason: "unavailable" };
};

const _requestKey = (request) =>
  _hash(`translate|v${CACHE_VERSION}|${request.source ?? "auto"}|${request.target}|${settings.formality}|${request.text}`);

/**
 * A translation, from the cache, from a request already on its way, or from Proton. It always
 * resolves: { ok: true, text, source } or { ok: false, reason, detail? }. Two renders of one search
 * share the request, so it is billed once.
 */
const _translate = async (request, { fetcher, visitor }) => {
  try {
    const key = _requestKey(request);
    const hit = await store.get(key);
    if (hit) return { ok: true, text: hit.value.text, source: hit.value.source ?? null };
    await _loadDay();
    // Checked after the last await, so two renders of one search can't both start a request.
    if (inflight.has(key)) return inflight.get(key);
    const failure = failures.get(key);
    if (failure && failure.expires > clock.now()) return failure.outcome;
    const chars = _count(request.text);
    const refusal = _admit(chars, visitor);
    if (refusal) return { ok: false, ...refusal };
    const pending = (async () => {
      active += 1;
      try {
        const outcome = await _callApi(request, fetcher, clock.now() + JOB_BUDGET_MS);
        if (!outcome.ok) {
          _spend(-chars);
          const failed = { ok: false, reason: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}) };
          if (outcome.keep) _remember(failures, key, { outcome: failed, expires: clock.now() + FAILURE_MS }, FAILURE_LIMIT);
          return failed;
        }
        if (Number.isFinite(outcome.characters) && outcome.characters >= 0) _spend(outcome.characters - chars);
        const value = { text: outcome.text, source: outcome.source };
        await store.set(key, value, CACHE_MS);
        return { ok: true, ...value };
      } catch {
        _spend(-chars);
        return { ok: false, reason: "unavailable" };
      } finally {
        active -= 1;
        inflight.delete(key);
      }
    })();
    inflight.set(key, pending);
    return pending;
  } catch {
    return { ok: false, reason: "unavailable" };
  }
};

// ---------------------------------------------------------------- tokens and routes

// degoog's ctx.apiBase leaves out the DEGOOG_BASE_URL path (v1.1.1), so add it here.
const _basePath = () => {
  const value = String(globalThis.process?.env?.DEGOOG_BASE_URL ?? "").trim().replace(/\/+$/, "");
  if (!value) return "";
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const path = new URL(value).pathname.replace(/\/+$/, "");
    return path === "/" ? "" : path;
  } catch {
    return "";
  }
};

const _routeUrl = (route) => {
  if (!apiBase) return "";
  const base = _basePath();
  const prefix = base && !apiBase.startsWith(`${base}/`) ? `${base}${apiBase}` : apiBase;
  return `${prefix}${route}`;
};

/** A short name for a visitor that says nothing about their address. Empty when degoog gave none. */
const _visitorTag = (ip) => {
  const text = typeof ip === "string" ? ip.trim() : "";
  return text ? createHmac("sha256", SECRET).update(`visitor:${text}`).digest("base64url").slice(0, 10) : "";
};

const _tokenMac = (visitor, expires) =>
  createHmac("sha256", SECRET).update(`ptr:${visitor}:${expires}`).digest("base64url").slice(0, 32);

/**
 * A token for the /translate route, issued with each panel. Another site can make a visitor's browser
 * post to the route but can't read a panel, so it has no token and spends none of the credits.
 */
const _issueToken = (visitor, now = clock.now()) => {
  const expires = (now + TOKEN_TTL_MS).toString(36);
  return `${visitor || "-"}.${expires}.${_tokenMac(visitor || "-", expires)}`;
};

/** The visitor a valid, unexpired token was issued to ("" when unknown), or null. */
const _checkToken = (token, now = clock.now()) => {
  const match = /^([\w-]{1,10})\.([0-9a-z]{1,12})\.([\w-]{32})$/.exec(typeof token === "string" ? token : "");
  if (!match) return null;
  const [, visitor, expires, mac] = match;
  if (parseInt(expires, 36) < now) return null;
  const expected = Buffer.from(_tokenMac(visitor, expires));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return visitor === "-" ? "" : visitor;
};

const _json = (status, data) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });

/** The request body as text, or null when it is larger than the limit. */
const _readBody = async (request, limit) => {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  const reader = request.body?.getReader?.();
  if (!reader) return "";
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
};

/** What the route answers script.js: the translation with the language names to show, or why there is none. */
const _answer = (outcome, request, { locale, auto, admin }) => {
  if (!outcome.ok) {
    const failed = { ok: false, reason: outcome.reason };
    if (admin && outcome.detail) failed.message = _t(`admin.${outcome.detail}`, undefined, locale);
    return failed;
  }
  const { names } = _names(locale);
  const shown = request.source ?? outcome.source;
  return {
    ok: true,
    text: outcome.text,
    source: outcome.source ?? "",
    sourceName: shown ? names.get(shown) ?? "" : "",
    targetName: names.get(request.target) ?? "",
    same: Boolean(auto) && !request.source && _sameLanguage(outcome.source, request.target),
  };
};

export const routes = [
  {
    // Translates what a visitor typed into a panel, or finishes a translation the slot started. It
    // needs the token issued with the panel and has the same limits and budgets behind it as the slot.
    method: "post",
    path: "/translate",
    rateLimit: true,
    async handler(request, routeContext) {
      const fail = (status, reason) => _json(status, { ok: false, reason });
      try {
        if (!settings.apiKey || typeof pluginFetch !== "function") return fail(503, "unavailable");
        // A JSON body makes browsers ask this server before another site may send it.
        if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return fail(415, "unavailable");
        const raw = await _readBody(request, BODY_LIMIT);
        if (raw === null) return fail(413, "tooLong");
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch {
          body = null;
        }
        if (!body || typeof body !== "object") return fail(400, "unavailable");
        const visitor = _checkToken(body.token);
        if (visitor === null) return fail(403, "expired");
        const text = typeof body.text === "string" ? body.text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").trim() : "";
        if (!text || !/\p{L}/u.test(text)) return fail(400, "unavailable");
        if (text.length > settings.maxChars) return fail(413, "tooLong");
        const target = _canonCode(body.target);
        const source = body.source ? _canonCode(body.source) : null;
        if (!target || (body.source && !source)) return fail(400, "unavailable");
        const translation = { text, source, target };
        const outcome = await _translate(translation, { fetcher: pluginFetch, visitor });
        return _json(
          200,
          _answer(outcome, translation, {
            locale: _safeLocale(body.locale),
            auto: body.auto === true,
            admin: routeContext?.authenticated === true,
          }),
        );
      } catch {
        return fail(500, "unavailable");
      }
    },
  },
];

// ---------------------------------------------------------------- rendering

const _options = (langs, selected) =>
  langs.order
    .map((code) => `<option value="${code}"${code === selected ? " selected" : ""}>${_esc(langs.names.get(code))}</option>`)
    .join("");

/**
 * The card. `state` is "empty", "pending", "done", "same" (the text is already in the visitor's
 * language), "error" or "setup" (no usable key, shown to a signed-in admin only). `form` adds the controls script.js drives, and `live` means script.js can
 * reach the route.
 */
const _card = (view) => {
  const { locale, state, form, live, nojs } = view;
  const tr = (key, vars) => _esc(_t(key, vars, locale));
  if (state === "setup") {
    // Only the note: without a key there is nothing to translate with.
    const foot =
      `<span class="ptr-note" data-ptr-note data-ptr-kind="error" role="status">${tr(`admin.${view.detail}`)}</span>` +
      `<span class="ptr-actions"><span class="ptr-brand">${tr("labels.brand")}</span></span>`;
    const attrs = ` data-ptr-key="${_esc(view.key)}" data-ptr-locale="${_esc(locale)}"`;
    return { title: "", html: _render({ state, mode: "static", attrs, bar: "", input: "", result: "", foot }) };
  }
  const langs = _names(locale);
  const name = (code) => (code ? langs.names.get(code) ?? "" : "");
  const source = view.source ?? null;
  const detected = view.detected ?? null;
  const target = view.target;
  const output = state === "done" || (state === "same" && !form) ? view.output ?? "" : "";
  const max = new Intl.NumberFormat(locale).format(settings.maxChars);

  let note = "";
  let kind = "";
  if (state === "pending") {
    note = tr("labels.loading");
  } else if (state === "error") {
    kind = "error";
    note = view.admin && view.detail ? tr(`admin.${view.detail}`) : tr(`status.${REASON_KEYS[view.reason] ?? "unavailable"}`, { max });
  } else if (state === "same") {
    note = tr(form ? "status.same" : "status.sameStatic", { language: name(target) });
  } else if (state === "done" && form && !source && detected) {
    note = tr("labels.detected", { language: name(detected) });
  }

  const data = [
    ["key", view.key],
    ["locale", locale],
    ["max", settings.maxChars],
    ["source", source ?? ""],
    ["target", target],
    ["detected", detected ?? ""],
    ["auto", view.auto ? "1" : ""],
  ];
  if (live) data.push(["url", _routeUrl("/translate")], ["token", _issueToken(view.visitor, view.now)]);
  let attrs = data.map(([key, value]) => ` data-ptr-${key}="${_esc(value)}"`).join("");
  if (live) {
    attrs += CLIENT_MESSAGES.map(([attr, key]) => ` data-ptr-msg-${attr}="${tr(key, { max, language: "{language}" })}"`).join("");
  }

  const bar = form
    ? `<span class="ptr-select-wrap degoog-select-wrap"><select class="ptr-select degoog-input" data-ptr-source aria-label="${tr("labels.from")}">` +
      `<option value=""${source ? "" : " selected"}>${tr("labels.detect")}</option>${_options(langs, source)}</select></span>` +
      `<button type="button" class="ptr-swap degoog-icon-btn" data-ptr-swap aria-label="${tr("labels.swap")}" title="${tr("labels.swap")}">` +
      `<i class="fa-solid fa-right-left" aria-hidden="true"></i></button>` +
      `<span class="ptr-select-wrap degoog-select-wrap"><select class="ptr-select degoog-input" data-ptr-target aria-label="${tr("labels.to")}">` +
      `${_options(langs, target)}</select></span>`
    : `<span class="ptr-lang" data-ptr-source-label>${_esc(name(source ?? detected)) || tr("labels.detect")}</span>` +
      `<i class="fa-solid fa-arrow-right ptr-arrow" aria-hidden="true"></i>` +
      `<span class="ptr-lang" data-ptr-target-label>${_esc(name(target))}</span>`;

  const text = _esc(view.text ?? "");
  const input = form
    ? `<textarea class="ptr-input degoog-input" data-ptr-input rows="3" maxlength="${settings.maxChars}" dir="auto" autocomplete="off" ` +
      `autocapitalize="off" spellcheck="false" placeholder="${tr("labels.placeholder")}" aria-label="${tr("labels.input")}">${text}</textarea>`
    : `<div class="ptr-text" data-ptr-input dir="auto">${text}</div>`;

  const result =
    `<div class="ptr-output" data-ptr-output dir="auto" lang="${_esc(target)}"${state === "pending" ? ' aria-busy="true"' : ""}>${_esc(output)}</div>` +
    (nojs
      ? ""
      : `<button type="button" class="ptr-copy degoog-icon-btn" data-ptr-copy aria-label="${tr("labels.copy")}" title="${tr("labels.copy")}"` +
        `${output ? "" : " hidden"}><i class="fa-regular fa-copy" aria-hidden="true"></i></button>`);

  const foot =
    `<span class="ptr-note" data-ptr-note data-ptr-kind="${kind}" role="status">${note}</span>` +
    `<span class="ptr-actions"><span class="ptr-brand">${tr("labels.brand")}</span>` +
    (form ? `<button type="button" class="ptr-go degoog-btn degoog-btn--primary" data-ptr-go>${tr("labels.translate")}</button>` : "") +
    `</span>`;

  const html = _render({ state, mode: form ? "form" : "static", attrs, bar, input, result, foot });
  // No heading: the language bar already says what the panel is.
  return { title: "", html };
};

// ---------------------------------------------------------------- slot

const SETTINGS_SCHEMA = [
  {
    key: "apiKey",
    label: "Proton API key",
    type: "password",
    secret: true,
    default: "",
    description:
      "Create a key under API keys at account.proton.me/translate/api-usage. It needs a Proton plan with Lumo API access, and translations are paid from that plan's credits. The key stays on your degoog server. Nothing is translated until it is set.",
  },
  {
    key: "defaultTarget",
    label: "Translate into",
    type: "select",
    options: ["auto", ...CODES],
    optionLabels: ["The visitor's language", ...LANGUAGES.map(([, name]) => name)],
    default: "auto",
    description:
      "The language for searches that name none, such as \"translate bonjour\". The visitor's language comes from their browser, with English as the fallback.",
  },
  {
    key: "formality",
    label: "Formality",
    type: "select",
    options: ["auto", "formal", "informal"],
    optionLabels: ["As in the original", "Formal", "Informal"],
    default: "auto",
    description: "Whether translations address the reader formally or informally, in languages that make the difference.",
  },
  {
    key: "maxChars",
    label: "Longest text",
    type: "number",
    default: String(DEFAULT_MAX_CHARS),
    min: String(MIN_MAX_CHARS),
    max: String(MAX_MAX_CHARS),
    description: `The most characters one translation may have, from ${MIN_MAX_CHARS} to ${MAX_MAX_CHARS}. Longer texts are not sent.`,
  },
  {
    key: "dailyChars",
    label: "Daily character limit",
    type: "number",
    default: String(DEFAULT_DAILY_CHARS),
    min: "0",
    max: String(MAX_DAILY_CHARS),
    description:
      "The most characters sent to Proton per day (UTC), for all visitors together. Proton bills 5 credits per million characters. 0 turns the limit off.",
  },
  {
    key: "bareMatch",
    label: "Match \"… in <language>\" on its own",
    type: "toggle",
    default: "false",
    description:
      "Also translate searches without the word translate, such as \"good morning in italian\". Searches such as \"news in german\" then show a translation too.",
  },
  {
    key: "interactive",
    label: "Let visitors type in the panel",
    type: "toggle",
    default: "true",
    description:
      "Show a text box, language menus and a Translate button, and open an empty translator for searches such as \"translate\" or \"english to spanish\". Turn off to only translate what was searched for.",
  },
];

export const slot = {
  id: "proton-translate",
  name: "Proton Translate",
  description:
    "Translates text between 75 languages with Proton Translate, for searches such as \"translate good morning to french\". Needs your own Proton API key.",
  isClientExposed: false,
  supportsNojs: true,
  position: "at-a-glance",
  slotPositions: ["at-a-glance", "above-results"],
  settingsSchema: SETTINGS_SCHEMA,

  init(ctx) {
    template = ctx?.template || "";
    pluginFetch = typeof ctx?.fetch === "function" ? ctx.fetch : null;
    apiBase = typeof ctx?.apiBase === "string" ? ctx.apiBase.replace(/\/+$/, "") : "";
    store = _makeStore(_useCache(ctx, "ext:proton-translate:translations", CACHE_MS));
    budgetStore = _makeStore(_useCache(ctx, "ext:proton-translate:budget", BUDGET_CACHE_MS));
  },

  configure(next) {
    const raw = String(next?.apiKey ?? "").trim();
    // The key goes into a header, so anything but printable ASCII is no key.
    const apiKey = /^[\x21-\x7e]{1,512}$/.test(raw) ? raw : "";
    if (apiKey !== settings.apiKey) Object.assign(account, { until: 0, detail: "", generation: account.generation + 1 });
    settings.apiKey = apiKey;
    settings.keyProblem = apiKey ? "" : raw ? "badKey" : "noKey";
    settings.defaultTarget = _canonCode(next?.defaultTarget) ?? "auto";
    const formality = String(next?.formality ?? "").trim().toLowerCase();
    settings.formality = formality === "formal" || formality === "informal" ? formality : "auto";
    settings.maxChars = _int(next?.maxChars, DEFAULT_MAX_CHARS, MIN_MAX_CHARS, MAX_MAX_CHARS);
    settings.dailyChars = _int(next?.dailyChars, DEFAULT_DAILY_CHARS, 0, MAX_DAILY_CHARS);
    settings.bareMatch = _flag(next?.bareMatch, false);
    settings.interactive = _flag(next?.interactive, true);
  },

  trigger(query) {
    const parsed = _parseQuery(query);
    if (!parsed) return false;
    // Without a key only a signed-in admin gets a panel, a note about the setting. trigger cannot
    // tell who is asking, so searches that name translation go on to execute, which can.
    if (!settings.apiKey) return !parsed.weak;
    return parsed.kind !== "empty" || settings.interactive;
  },

  async execute(query, context) {
    const empty = { title: "", html: "" };
    try {
      const parsed = _parseQuery(query);
      if (!parsed) return empty;
      const locale = _safeLocale(context?.locale);
      if (!settings.apiKey) {
        if (parsed.weak || context?.authenticated !== true) return empty;
        return _card({ locale, state: "setup", detail: settings.keyProblem || "noKey", key: _hash(`card|${locale}|setup`).slice(0, 16) });
      }
      const nojs = context?.nojs === true;
      const live = !nojs && Boolean(apiBase);
      const visitor = _visitorTag(context?.clientIp);
      const target = parsed.target ?? _defaultTarget(locale);
      const view = {
        locale,
        nojs,
        live,
        form: live && settings.interactive,
        visitor,
        now: Number.isFinite(context?.now) ? context.now : clock.now(),
        admin: context?.authenticated === true,
        key: _hash(`card|${locale}|${String(query).trim()}`).slice(0, 16),
        text: parsed.text,
        source: parsed.source,
        target,
        auto: !parsed.target,
      };
      if (parsed.kind === "empty") return view.form ? _card({ ...view, state: "empty" }) : empty;

      const fetcher = typeof context?.fetch === "function" ? context.fetch : pluginFetch;
      if (typeof fetcher !== "function") return empty;
      const job = _translate({ text: parsed.text, source: parsed.source, target }, { fetcher, visitor });
      const outcome = await _within(job, live ? waits.paint : waits.full);
      // script.js asks the route for the same translation, which waits on this request.
      if (!outcome) return live ? _card({ ...view, state: "pending" }) : parsed.weak ? empty : _card({ ...view, state: "error", reason: "slow" });
      if (!outcome.ok) return parsed.weak ? empty : _card({ ...view, state: "error", reason: outcome.reason, detail: outcome.detail });
      const same = view.auto && !parsed.source && _sameLanguage(outcome.source, target);
      // A search that named no language and is already in the visitor's own asks for nothing to show.
      if (same && parsed.weak) return empty;
      return _card({ ...view, state: same ? "same" : "done", detected: outcome.source, output: outcome.text });
    } catch {
      return empty;
    }
  },
};

export const _internals = {
  parseQuery: _parseQuery,
  canonCode: _canonCode,
  fromLocale: _fromLocale,
  sameLanguage: _sameLanguage,
  names: _names,
  issueToken: _issueToken,
  checkToken: _checkToken,
  visitorTag: _visitorTag,
  languages: LANGUAGES,
  languageNames: () => [...LANGUAGE_BY_NAME.keys()],
  grammarWords: () => [
    ...TO_WORDS,
    "from",
    ...LEAD_KEYWORDS,
    ...TRAIL_KEYWORDS,
    ...SAY_PREFIXES.flat(),
    ...WHAT_PREFIXES.flat(),
    "proton",
  ],
  settings: () => settings,
  state: () => ({ day: { ...day }, minute: { ...minute }, health: { ...health }, account: { ...account }, rate: { ...rate }, active, inflight: inflight.size }),
  limits: {
    requestsPerMinute: REQUESTS_PER_MINUTE,
    visitorPerMinute: VISITOR_PER_MINUTE,
    maxActive: MAX_ACTIVE,
    tokenTtlMs: TOKEN_TTL_MS,
    cacheMs: CACHE_MS,
    bodyLimit: BODY_LIMIT,
    grammarRoom: GRAMMAR_ROOM,
  },
  apiUrl: API_URL,
  userAgent: USER_AGENT,
  version: VERSION,
  setClock: (next) => Object.assign(clock, next),
  setWaits: (next) => Object.assign(waits, next),
  clearState: () => {
    store.clear();
    budgetStore.clear();
    inflight.clear();
    failures.clear();
    visitors.clear();
    nameCache.clear();
    Object.assign(minute, { start: 0, used: 0 });
    Object.assign(day, { key: "", used: 0, loaded: false, loading: null });
    Object.assign(health, { failures: 0, since: 0, pausedUntil: 0 });
    Object.assign(account, { until: 0, detail: "", generation: account.generation + 1 });
    rate.until = 0;
    active = 0;
  },
};

export default { slot, routes };
