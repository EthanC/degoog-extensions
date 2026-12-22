import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const pluginDir = path.resolve("plugins/proton-translate");
const manifest = JSON.parse(await readFile("package.json", "utf8"));
const template = await readFile(path.join(pluginDir, "template.html"), "utf8");
const readme = await readFile(path.join(pluginDir, "README.md"), "utf8");
const LOCALES = ["en", "de", "fr", "it"];
const locales = Object.fromEntries(
  await Promise.all(
    LOCALES.map(async (lang) => [lang, JSON.parse(await readFile(path.join(pluginDir, "locales", `${lang}.json`), "utf8"))]),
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
const { slot, routes, _internals } = mod;

// ---------------------------------------------------------------- harness

const API_BASE = "/api/plugin/test-proton-translate";
const KEY = "test-proton-key";
const BASE_TIME = Date.parse("2026-12-01T12:00:00Z");

// A shared cache like degoog's: async, and values go through JSON as they do with Valkey.
const cacheBank = new Map();
const useCache = (namespace) => {
  if (!cacheBank.has(namespace)) cacheBank.set(namespace, new Map());
  const bank = cacheBank.get(namespace);
  return {
    get: async (key) => (bank.has(key) ? JSON.parse(bank.get(key)) : null),
    set: async (key, value) => void bank.set(key, JSON.stringify(value)),
    delete: async (key) => void bank.delete(key),
    clear: async () => void bank.clear(),
  };
};

const calls = [];
let responder = null;
let now = BASE_TIME;
const fakeFetch = async (url, options) => {
  calls.push({ url, options, body: JSON.parse(options.body) });
  return responder(url, options, calls.length);
};

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const translated = (text, source = "en", characters) =>
  jsonResponse({ translations: [{ text, source }], usage: characters === undefined ? {} : { characters } });
const refused = (status, code) => jsonResponse({ error: { code, message: "refused" } }, status);

slot.t = translator;
slot.init({ template, fetch: fakeFetch, apiBase: API_BASE, useCache });
const defaults = Object.fromEntries(slot.settingsSchema.map((field) => [field.key, field.default]));
const configure = (overrides = {}) => slot.configure({ ...defaults, apiKey: KEY, ...overrides });

const warnings = [];
console.warn = (...args) => void warnings.push(args.join(" "));

const reset = (overrides = {}) => {
  _internals.clearState();
  cacheBank.forEach((bank) => bank.clear());
  calls.length = 0;
  warnings.length = 0;
  now = BASE_TIME;
  responder = () => translated("Hallo", "en");
  _internals.setClock({ now: () => now, sleep: async () => {} });
  _internals.setWaits({ paint: 150, full: 300 });
  configure(overrides);
};

const decode = (text) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#123;/g, "{")
    .replace(/&amp;/g, "&");

const attr = (html, name) => {
  const match = new RegExp(`\\sdata-ptr-${name}="([^"]*)"`).exec(html);
  return match ? decode(match[1]) : null;
};

/** The text inside the element that carries a data attribute. */
const field = (html, name) => {
  const match = new RegExp(`<(\\w+)[^>]*\\sdata-ptr-${name}(?=[=\\s>])[^>]*>([\\s\\S]*?)</\\1>`).exec(html);
  return match ? decode(match[2].replace(/<[^>]+>/g, "")) : null;
};

const run = (query, context = {}) => slot.execute(query, { locale: "en-US", clientIp: "203.0.113.7", ...context });
const html = async (query, context) => (await run(query, context)).html;

const route = routes.find((entry) => entry.path === "/translate");
const post = (body, { headers = {}, authenticated = false } = {}) =>
  route.handler(
    new Request(`http://degoog.test${API_BASE}/translate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { authenticated },
  );
const token = (ip = "203.0.113.7") => _internals.issueToken(_internals.visitorTag(ip));

/** Lets requests that were answered late finish, so they don't write into the next test's cache. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const parse = (query) => _internals.parseQuery(query);

// ---------------------------------------------------------------- manifest and module

test("the Store manifest lists the plugin with the module's version", () => {
  const entry = manifest.plugins.find((item) => item.path === "plugins/proton-translate");
  assert.ok(entry, "missing manifest entry");
  assert.equal(entry.name, "Proton Translate");
  assert.equal(entry.type, "slot");
  assert.equal(entry.version, _internals.version);
  assert.match(entry.minDegoogVersion, /^\d+\.\d+\.\d+$/);
  assert.match(_internals.userAgent, new RegExp(`/${_internals.version.replace(/\./g, "\\.")} `));
});

test("the module exports a slot and a route the way degoog's registries expect", () => {
  assert.equal(mod.default.slot, slot);
  assert.equal(mod.default.routes, routes);
  assert.equal(slot.name, "Proton Translate");
  assert.equal(slot.position, "at-a-glance");
  assert.deepEqual(slot.slotPositions, ["at-a-glance", "above-results"]);
  assert.equal(slot.isClientExposed, false);
  assert.equal(slot.supportsNojs, true);
  assert.equal(typeof slot.trigger, "function");
  assert.equal(typeof slot.execute, "function");
  assert.deepEqual(
    routes.map((entry) => [entry.method, entry.path, entry.rateLimit]),
    [["post", "/translate", true]],
  );
});

test("the settings schema keeps the key secret and uses string defaults", () => {
  const byKey = Object.fromEntries(slot.settingsSchema.map((item) => [item.key, item]));
  assert.equal(byKey.apiKey.type, "password");
  assert.equal(byKey.apiKey.secret, true);
  assert.equal(byKey.apiKey.default, "");
  for (const item of slot.settingsSchema) assert.equal(typeof item.default, "string", item.key);
  assert.equal(byKey.defaultTarget.options.length, 76);
  assert.equal(byKey.defaultTarget.options.length, byKey.defaultTarget.optionLabels.length);
  assert.equal(byKey.formality.options.length, byKey.formality.optionLabels.length);
  assert.equal(byKey.bareMatch.default, "false");
  assert.equal(byKey.interactive.default, "true");
  const reserved = ["disabled", "slotPosition", "slotSearchTypes", "priority", "score", "outgoingTransport", "searchTypeOverride", "theme", "shortcuts"];
  for (const item of slot.settingsSchema) assert.ok(!reserved.includes(item.key), item.key);
});

// ---------------------------------------------------------------- languages

// What GET /v1/languages answered on 2026-12-22.
const PROTON_CODES =
  "af am ar az be bg bn bs ca cs cy da de el en en-GB es et eu fa fi fr ga gl gu he hi hr hu hy id is it ja ka kk km kn ko lt lv mk ml mn mr ms my ne nl no pa pl ps pt pt-BR ro ru si sk sl sq sr sv sw ta te th tl tr uk ur uz vi zh-Hans zh-Hant".split(
    " ",
  );

test("the bundled languages are Proton's 75", () => {
  const codes = _internals.languages.map(([code]) => code);
  assert.equal(codes.length, 75);
  assert.deepEqual([...codes].sort(), [...PROTON_CODES].sort());
  assert.equal(new Set(codes).size, 75);
});

test("every language name points at one language, and none is a grammar word", () => {
  const total = _internals.languages.reduce((sum, [, ...names]) => sum + names.length, 0);
  const names = _internals.languageNames();
  // "Chinese (Simplified)" is also listed as "chinese simplified", so no two names may collapse into one.
  assert.equal(names.length, total);
  const grammar = new Set(_internals.grammarWords());
  for (const name of names) {
    assert.ok(name.split(" ").length <= 3, name);
    for (const word of name.split(" ")) assert.ok(!grammar.has(word), `${name} contains the grammar word ${word}`);
  }
});

test("language codes and browser locales resolve to Proton's spelling", () => {
  assert.equal(_internals.canonCode("PT-br"), "pt-BR");
  assert.equal(_internals.canonCode("zh-hans"), "zh-Hans");
  assert.equal(_internals.canonCode("zh"), null);
  assert.equal(_internals.canonCode("xx"), null);
  assert.equal(_internals.canonCode(undefined), null);
  const cases = {
    "en-US": "en",
    "en-GB": "en-GB",
    de: "de",
    "de-AT": "de",
    "pt-BR": "pt-BR",
    "pt-PT": "pt",
    zh: "zh-Hans",
    "zh-CN": "zh-Hans",
    "zh-TW": "zh-Hant",
    "zh-Hant-HK": "zh-Hant",
    "nb-NO": "no",
    fil: "tl",
    "he-IL": "he",
    iw: "he",
    es_MX: "es",
  };
  for (const [locale, code] of Object.entries(cases)) assert.equal(_internals.fromLocale(locale), code, locale);
  assert.equal(_internals.fromLocale("xx-YY"), null);
  assert.equal(_internals.fromLocale(""), null);
});

test("language names follow the visitor's language and fall back to English", () => {
  const english = _internals.names("en-US");
  assert.equal(english.names.get("de"), "German");
  assert.equal(english.names.get("zh-Hans"), "Chinese (Simplified)");
  assert.equal(english.order.length, 75);
  assert.equal(english.order[0], "af");
  const german = _internals.names("de");
  assert.equal(german.names.size, 75);
  assert.equal(german.names.get("de"), "Deutsch");
  assert.equal(german.names.get("fr"), "Französisch");
  for (const lang of ["fr", "it", "ja"]) {
    for (const [code, name] of _internals.names(lang).names) {
      assert.ok(name && name.toLowerCase() !== code.toLowerCase(), `${lang}: ${code}`);
      assert.equal(name.charAt(0), name.charAt(0).toLocaleUpperCase(lang), `${lang}: ${name}`);
    }
  }
});

test("a text counts as already translated only within one language", () => {
  assert.equal(_internals.sameLanguage("en", "en"), true);
  assert.equal(_internals.sameLanguage("en", "en-GB"), true);
  assert.equal(_internals.sameLanguage("pt-BR", "pt"), true);
  assert.equal(_internals.sameLanguage("zh-Hant", "zh-Hans"), false);
  assert.equal(_internals.sameLanguage("fr", "en"), false);
  assert.equal(_internals.sameLanguage(null, "en"), false);
});

// ---------------------------------------------------------------- triggers

const PARSED = [
  ["translate", "empty", "", null, null],
  ["Translate", "empty", "", null, null],
  ["translator", "empty", "", null, null],
  ["proton translate", "empty", "", null, null],
  ["translate hello to spanish", "translate", "hello", null, "es"],
  ["Translate Hello to Spanish", "translate", "Hello", null, "es"],
  ["translate hello into spanish", "translate", "hello", null, "es"],
  ["translate hello in spanish", "translate", "hello", null, "es"],
  ["translate hello to spanish?", "translate", "hello", null, "es"],
  ["translate: hello to spanish", "translate", "hello", null, "es"],
  ["translate hello", "translate", "hello", null, null],
  ["translate where is the library?", "translate", "where is the library?", null, null],
  ["translate good morning from english to french", "translate", "good morning", "en", "fr"],
  ["translate hallo welt to english from german", "translate", "hallo welt", "de", "en"],
  ["translate hallo from german", "translate", "hallo", "de", null],
  ['translate "to be or not to be" to german', "translate", "to be or not to be", null, "de"],
  ["translate to be or not to be to german", "translate", "to be or not to be", null, "de"],
  ["translate “guten morgen” to english", "translate", "guten morgen", null, "en"],
  ["translate „guten morgen“ to english", "translate", "guten morgen", null, "en"],
  ["translate «bonjour» to english", "translate", "bonjour", null, "en"],
  ['translate "english" to spanish', "translate", "english", null, "es"],
  ['translate he said "hello" to me to french', "translate", 'he said "hello" to me', null, "fr"],
  ["translate こんにちは to english", "translate", "こんにちは", null, "en"],
  ["translate ça va to english", "translate", "ça va", null, "en"],
  ["translate what’s up to german", "translate", "what’s up", null, "de"],
  ["translate hello to simplified chinese", "translate", "hello", null, "zh-Hans"],
  ["translate hello to chinese", "translate", "hello", null, "zh-Hans"],
  ["translate hello to mandarin", "translate", "hello", null, "zh-Hans"],
  ["translate hello to chinese (traditional)", "translate", "hello", null, "zh-Hant"],
  ["translate hello to traditional chinese", "translate", "hello", null, "zh-Hant"],
  ["translate hello to brazilian portuguese", "translate", "hello", null, "pt-BR"],
  ["translate hello to british english", "translate", "hello", null, "en-GB"],
  ["translate hello in farsi", "translate", "hello", null, "fa"],
  ["translate hello to tagalog", "translate", "hello", null, "tl"],
  ["translate hello to Español", "translate", "hello", null, "es"],
  ["translate hello to português", "translate", "hello", null, "pt"],
  ["translate hello to deutsch", "translate", "hello", null, "de"],
  ["translate file to spanish", "translate", "file", null, "es"],
  ["translate i am fluent in german", "translate", "i am fluent", null, "de"],
  ["how do you say thank you in japanese", "translate", "thank you", null, "ja"],
  ["how do you say thank you in japanese?", "translate", "thank you", null, "ja"],
  ["how to say hello in brazilian portuguese", "translate", "hello", null, "pt-BR"],
  ["how do i say good night in korean", "translate", "good night", null, "ko"],
  ["how would you say cheers in polish", "translate", "cheers", null, "pl"],
  ["bonjour translate to english", "translate", "bonjour", null, "en"],
  ["merci beaucoup translate in english", "translate", "merci beaucoup", null, "en"],
  ["english to spanish", "empty", "", "en", "es"],
  ["English to Spanish", "empty", "", "en", "es"],
  ["english into spanish", "empty", "", "en", "es"],
  ["from english to spanish", "empty", "", "en", "es"],
  ["english to spanish translator", "empty", "", "en", "es"],
  ["english spanish translator", "empty", "", "en", "es"],
  ["french to english translation", "empty", "", "fr", "en"],
  ["translate english to spanish", "empty", "", "en", "es"],
  ["translate from german to english", "empty", "", "de", "en"],
  ["translate to german", "empty", "", null, "de"],
  ["translate in german", "empty", "", null, "de"],
  ["translate from german", "empty", "", "de", null],
  ["translate english", "empty", "", null, "en"],
  ["spanish translator", "empty", "", null, "es"],
  ["polish to english", "empty", "", "pl", "en"],
  ["translate app", "empty", "", null, null],
  ["translate this", "empty", "", null, null],
  ["translate website", "empty", "", null, null],
  ["translate pdf online free", "empty", "", null, null],
  ["google translate to english", "empty", "", null, "en"],
];

test("searches that ask for a translation are read as written", () => {
  reset();
  for (const [query, kind, text, source, target] of PARSED) {
    const parsed = parse(query);
    assert.ok(parsed, `no match: ${query}`);
    assert.deepEqual(
      { kind: parsed.kind, text: parsed.text, source: parsed.source, target: parsed.target, weak: parsed.weak },
      { kind, text, source, target, weak: false },
      query,
    );
    assert.equal(slot.trigger(query), true, query);
  }
});

const NEGATIVE = [
  "",
  " ",
  "t",
  "hello",
  "weather",
  "google translate",
  "deepl",
  "translation",
  "translation services",
  "translation of hamlet",
  "translator jobs",
  "lost in translation",
  "bible translation in english",
  "war and peace translated into english",
  "how to say no",
  "how do you say goodbye",
  "how to say hello in sign language",
  "english to spanish dictionary",
  "english to metric",
  "thai to go",
  "from german",
  "german",
  "german shepherd",
  "french toast",
  "english breakfast",
  "polish sausage recipe",
  "learn spanish",
  "spanish to",
  "to spanish",
  "in german",
  "news in german",
  "good morning in italian",
  "what is hello in spanish",
  "hello to spanish",
  "flights from paris to london",
  "translate https://example.com to english",
  "translate www.example.com",
  "translate 12345",
  "translate 12345 to german",
  "translate ?!",
  "!translate hello",
  "translate site:example.com hello",
  "translate hello filetype:pdf",
  "pt cruiser",
  "it support",
  "is it down",
];

test("other searches are left alone", () => {
  reset();
  for (const query of NEGATIVE) {
    assert.equal(parse(query), null, query);
    assert.equal(slot.trigger(query), false, query);
  }
  for (const query of [null, undefined, 42, {}, ["translate"]]) assert.equal(slot.trigger(query), false);
});

const NO_KEY_NOTE = "No API key is set, so nothing is translated. Add one in the plugin’s settings. Only signed-in admins see this note.";
const BAD_KEY_NOTE =
  "The saved API key has characters no key can have, so nothing is translated. Paste it again in the plugin’s settings. Only signed-in admins see this note.";
// A key with a line break could smuggle a header, so it is no key.
const UNUSABLE_KEYS = ["", "  ", "abc\r\nX-Evil: 1", "ключ", "two words"];

test("without a usable API key visitors get no panel and nothing is sent", async () => {
  const nothing = { title: "", html: "" };
  for (const apiKey of UNUSABLE_KEYS) {
    reset({ apiKey });
    for (const query of ["translate", "translate hello to spanish", "english to spanish", "how do you say thanks in german"]) {
      // trigger cannot tell an admin from a visitor, so it hands the search to execute.
      assert.equal(slot.trigger(query), true, query);
      assert.deepEqual(await run(query), nothing, query);
      assert.deepEqual(await run(query, { nojs: true }), nothing, query);
      // Only degoog's own true counts as signed in.
      assert.deepEqual(await run(query, { authenticated: "true" }), nothing, query);
      assert.deepEqual(await run(query, { authenticated: 1 }), nothing, query);
    }
    assert.equal(slot.trigger("weather in paris"), false);
    assert.equal(calls.length, 0);
    assert.equal(warnings.length, 0);
  }
});

test("a signed-in admin is told that the key is missing", async () => {
  reset({ apiKey: "" });
  const card = await html("translate hello to spanish", { authenticated: true });
  assert.equal(attr(card, "state"), "setup");
  assert.equal(attr(card, "mode"), "static");
  assert.equal(field(card, "note"), NO_KEY_NOTE);
  assert.match(card, /data-ptr-kind="error"/);
  // Nothing to press, nothing for script.js to call and nothing of the search.
  assert.doesNotMatch(card, /<select|<textarea|<button|data-ptr-url|data-ptr-token|data-ptr-msg|hello/);
  assert.doesNotMatch(card, /\{\{|ptr\.[a-z]/);
  assert.equal(calls.length, 0);

  // The translator on its own and the no-JS page say the same, whatever the other settings are.
  for (const [query, context, settings] of [
    ["english to spanish", {}, {}],
    ["translate", {}, { interactive: "false" }],
    ["translate hello", { nojs: true }, {}],
    ["how do you say thanks in german", { locale: "en-GB" }, { bareMatch: "true" }],
  ]) {
    reset({ apiKey: "", ...settings });
    const shown = await html(query, { authenticated: true, ...context });
    assert.equal(attr(shown, "state"), "setup", query);
    assert.equal(field(shown, "note"), NO_KEY_NOTE, query);
  }
  reset({ apiKey: "   " });
  assert.equal(field(await html("translate hello", { authenticated: true }), "note"), NO_KEY_NOTE);
  assert.equal(calls.length, 0);
});

test("a saved key that cannot be a key gets its own note", async () => {
  for (const apiKey of ["abc\r\nX-Evil: 1", "ключ", "two words", "k".repeat(513)]) {
    reset({ apiKey });
    const card = await html("translate hello to spanish", { authenticated: true });
    assert.equal(attr(card, "state"), "setup", apiKey);
    assert.equal(field(card, "note"), BAD_KEY_NOTE, apiKey);
    assert.ok(!card.includes("X-Evil") && !card.includes("ключ"), "the card shows the key");
    assert.equal(calls.length, 0);
  }
});

test("searches without a word such as translate never show the note", async () => {
  reset({ apiKey: "", bareMatch: "true" });
  for (const query of ["bonjour in english", "what is bonjour in english"]) {
    assert.equal(slot.trigger(query), false, query);
    assert.deepEqual(await run(query, { authenticated: true }), { title: "", html: "" }, query);
  }
});

test("the note comes in every locale and goes once a key is saved", async () => {
  for (const locale of LOCALES) {
    for (const [apiKey, key] of [
      ["", "noKey"],
      ["two words", "badKey"],
    ]) {
      reset({ apiKey });
      const card = await html("translate hello to spanish", { authenticated: true, locale });
      assert.equal(field(card, "note"), locales[locale.slice(0, 2)].ptr.admin[key], `${locale} ${key}`);
      assert.doesNotMatch(card, /\{\{|ptr\.[a-z]/, locale);
    }
  }
  reset({ apiKey: "" });
  assert.equal(attr(await html("translate hello to spanish", { authenticated: true }), "state"), "setup");
  configure();
  responder = () => translated("Hola", "en");
  const card = await html("translate hello to spanish", { authenticated: true });
  assert.equal(attr(card, "state"), "done");
  assert.equal(field(card, "output"), "Hola");
});

test("the bare forms need their toggle, and explicit forms never do", () => {
  reset({ bareMatch: "true" });
  const weak = [
    ["good morning in italian", "good morning", "it"],
    ["what is hello in spanish", "hello", "es"],
    ["what's love in french", "love", "fr"],
    ["whats love in french?", "love", "fr"],
    ["news in german", "news", "de"],
    ['"the office" in spanish', "the office", "es"],
  ];
  for (const [query, text, target] of weak) {
    assert.deepEqual(parse(query), { kind: "translate", text, source: null, target, weak: true }, query);
  }
  // Still nothing for other connectors, long sentences or a bare language.
  for (const query of ["hello to spanish", "in german", "one two three four five six seven eight nine in german", "weather in paris"]) {
    assert.equal(parse(query), null, query);
  }
  assert.equal(parse("translate hello to spanish").weak, false);
  reset({ bareMatch: "false" });
  assert.equal(parse("good morning in italian"), null);
  assert.equal(parse("translate hello to spanish").target, "es");
});

test("the empty translator only opens when visitors may type in it", () => {
  reset({ interactive: "false" });
  for (const query of ["translate", "english to spanish", "translate app", "spanish translator"]) {
    assert.equal(parse(query).kind, "empty", query);
    assert.equal(slot.trigger(query), false, query);
  }
  assert.equal(slot.trigger("translate hello to spanish"), true);
});

test("texts longer than the limit are not matched", () => {
  reset({ maxChars: "20" });
  assert.equal(parse(`translate ${"a".repeat(20)} to german`).text.length, 20);
  assert.equal(parse(`translate ${"a".repeat(21)} to german`), null);
  assert.equal(parse(`translate ${"a ".repeat(200)} to german`), null);
});

test("trigger stays fast and linear on huge searches", () => {
  reset({ maxChars: "5000" });
  const time = (query) => {
    const started = process.hrtime.bigint();
    for (let i = 0; i < 20; i += 1) slot.trigger(query);
    return Number(process.hrtime.bigint() - started) / 1e6 / 20;
  };
  const shapes = [
    (n) => `translate ${"to in from english ".repeat(n)}`,
    (n) => `translate "${'" "'.repeat(n)}" to german`,
    (n) => `${"english to ".repeat(n)}spanish`,
    (n) => `translate ${"x".repeat(n * 16)} to german`,
  ];
  for (const shape of shapes) {
    // Within the limit the whole text is read, so that must stay quick too.
    assert.ok(time(shape(250)) < 20, "a search within the limit took too long");
    const small = time(shape(10_000));
    const large = time(shape(80_000));
    assert.ok(large < 5, `a 1 MB search took ${large} ms`);
    assert.ok(large < Math.max(1, small * 40), `time grew from ${small} ms to ${large} ms`);
  }
});

test("every example in the README triggers", () => {
  reset({ bareMatch: "true" });
  const rows = readme.split("\n").filter((line) => /^\| `/.test(line));
  assert.ok(rows.length >= 8, "the trigger table is missing");
  for (const row of rows) {
    const query = /^\| `([^`]+)`/.exec(row)[1];
    assert.equal(slot.trigger(query), true, query);
  }
  assert.match(readme, /screenshots\/1\.webp/);
});

// ---------------------------------------------------------------- settings

test("settings arrive as strings and are clamped", () => {
  reset({ maxChars: "999999", dailyChars: "-5", formality: "FORMAL", defaultTarget: "PT-br", bareMatch: "TRUE", interactive: "nope" });
  const current = _internals.settings();
  assert.equal(current.maxChars, 5000);
  assert.equal(current.dailyChars, 100_000);
  assert.equal(current.formality, "formal");
  assert.equal(current.defaultTarget, "pt-BR");
  assert.equal(current.bareMatch, true);
  assert.equal(current.interactive, true);
  reset({ maxChars: "3", dailyChars: "0", formality: "rude", defaultTarget: "klingon" });
  assert.equal(_internals.settings().maxChars, 20);
  assert.equal(_internals.settings().dailyChars, 0);
  assert.equal(_internals.settings().formality, "auto");
  assert.equal(_internals.settings().defaultTarget, "auto");
  slot.configure({});
  assert.equal(_internals.settings().apiKey, "");
  assert.equal(_internals.settings().maxChars, 500);
  slot.configure(undefined);
  assert.equal(_internals.settings().maxChars, 500);
});

// ---------------------------------------------------------------- the request to Proton

test("a translation sends Proton only the text and the languages", async () => {
  reset();
  responder = () => translated("Hola", "en", 5);
  const panel = await run("translate hello to spanish", { clientIp: "203.0.113.7" });
  assert.equal(panel.title, "");
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, "https://translate-api.proton.me/v1/translate");
  assert.equal(call.url, _internals.apiUrl);
  assert.equal(call.options.method, "POST");
  assert.deepEqual(call.body, { texts: ["hello"], target: "es" });
  assert.deepEqual(Object.keys(call.options.headers).sort(), ["Accept", "Authorization", "Content-Type", "User-Agent"]);
  assert.equal(call.options.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(call.options.headers["Content-Type"], "application/json");
  assert.equal(call.options.headers["User-Agent"], _internals.userAgent);
  assert.ok(call.options.signal, "the request has no timeout signal");
  assert.ok(!JSON.stringify(call).includes("203.0.113.7"));
});

test("the source language and the formality are sent when they are set", async () => {
  reset({ formality: "informal" });
  await run("translate good morning from english to french");
  assert.deepEqual(calls[0].body, { texts: ["good morning"], target: "fr", source: "en", formality: "informal" });
});

test("a search without a language translates into the visitor's own", async () => {
  const cases = [
    ["de-DE", "de"],
    ["pt-BR", "pt-BR"],
    ["zh-TW", "zh-Hant"],
    ["xx-YY", "en"],
    [undefined, "en"],
    ["not a locale!", "en"],
  ];
  for (const [locale, target] of cases) {
    reset();
    responder = () => translated("…", "fr");
    await run("translate bonjour", { locale });
    assert.equal(calls[0].body.target, target, String(locale));
  }
  reset({ defaultTarget: "ja" });
  responder = () => translated("…", "fr");
  await run("translate bonjour", { locale: "de-DE" });
  assert.equal(calls[0].body.target, "ja");
});

// ---------------------------------------------------------------- rendering

test("the finished card shows the text, the translation and the detected language", async () => {
  reset();
  responder = () => translated("Hola", "en", 5);
  const card = await html("translate hello to spanish");
  assert.equal(attr(card, "state"), "done");
  assert.equal(attr(card, "mode"), "form");
  assert.equal(attr(card, "target"), "es");
  assert.equal(attr(card, "source"), "");
  assert.equal(attr(card, "detected"), "en");
  assert.equal(attr(card, "auto"), "");
  assert.equal(attr(card, "max"), "500");
  assert.equal(attr(card, "locale"), "en-US");
  assert.equal(attr(card, "url"), `${API_BASE}/translate`);
  assert.match(attr(card, "key"), /^[0-9a-f]{16}$/);
  assert.equal(field(card, "input"), "hello");
  assert.equal(field(card, "output"), "Hola");
  assert.equal(field(card, "note"), "Detected: English");
  assert.match(card, /<textarea[^>]*data-ptr-input[^>]*maxlength="500"/);
  assert.match(card, /<option value="" selected>Detect language<\/option>/);
  assert.match(card, /<select[^>]*data-ptr-target[^>]*>[\s\S]*<option value="es" selected>Spanish<\/option>/);
  assert.match(card, /data-ptr-output[^>]*lang="es"/);
  assert.match(card, /data-ptr-copy/);
  assert.doesNotMatch(card, /data-ptr-copy[^>]*hidden/);
  assert.match(card, /data-ptr-go/);
  assert.match(card, /data-ptr-swap/);
  assert.equal(_internals.checkToken(attr(card, "token")), _internals.visitorTag("203.0.113.7"));
  assert.doesNotMatch(card, /\{\{|ptr\.[a-z]/);
  assert.ok(!card.includes(KEY));
  assert.ok(!card.includes("203.0.113.7"));
});

test("a named source language is selected and not reported as detected", async () => {
  reset();
  responder = () => translated("Bonjour", "en");
  const card = await html("translate good morning from english to french");
  assert.equal(attr(card, "source"), "en");
  assert.match(card, /<select[^>]*data-ptr-source[^>]*>[\s\S]*?<option value="en" selected>English<\/option>/);
  assert.doesNotMatch(card, /<option value="" selected>/);
  assert.equal(field(card, "note"), "");
});

test("the card follows the visitor's language", async () => {
  reset();
  responder = () => translated("Hallo", "en");
  const card = await html("translate hello", { locale: "de-DE" });
  assert.equal(attr(card, "target"), "de");
  assert.equal(attr(card, "auto"), "1");
  assert.equal(field(card, "note"), "Erkannt: Englisch");
  assert.match(card, /<option value="" selected>Sprache erkennen<\/option>/);
  assert.match(card, /<option value="de" selected>Deutsch<\/option>/);
  assert.equal(attr(card, "msg-copied"), "Kopiert");
  assert.equal(attr(card, "msg-detected"), "Erkannt: {language}");
  assert.equal(attr(card, "msg-toolong"), "Der Text ist zu lang. Erlaubt sind höchstens 500 Zeichen.");
  assert.doesNotMatch(card, /\{\{|ptr\.[a-z]/);
});

test("every locale renders a card without leaking keys", async () => {
  for (const locale of LOCALES) {
    reset();
    responder = () => translated("Hola", "en");
    const card = await html("translate hello to spanish", { locale });
    assert.equal(attr(card, "state"), "done", locale);
    assert.doesNotMatch(card, /\{\{|ptr\.[a-z]/, locale);
    for (const name of ["unavailable", "busy", "limit", "toolong", "expired", "same", "samestatic", "detected", "loading", "copied", "detect"]) {
      assert.ok(attr(card, `msg-${name}`), `${locale}: ${name}`);
    }
  }
});

test("text from the search and from Proton is escaped", async () => {
  reset();
  const nasty = '<script>alert("x")</script> {{ t:ptr.labels.copy }} & <b>';
  responder = () => translated(nasty, "en");
  const card = await html('translate <img src=x onerror=alert(1)> {{ t:ptr.labels.copy }} "q" to spanish');
  assert.doesNotMatch(card, /<script|<img|<b>|\{\{/);
  assert.equal(field(card, "output"), nasty);
  assert.equal(field(card, "input"), '<img src=x onerror=alert(1)> {{ t:ptr.labels.copy }} "q"');
  // The quotes of every attribute still close where they should.
  assert.equal(attr(card, "target"), "es");
});

test("a text already in the visitor's language asks for another language instead of repeating it", async () => {
  reset();
  responder = () => translated("hello", "en", 5);
  const card = await html("translate hello");
  assert.equal(attr(card, "state"), "same");
  assert.equal(attr(card, "auto"), "1");
  assert.equal(field(card, "output"), "");
  assert.equal(field(card, "note"), "This text is already in English. Choose another language.");
  assert.match(card, /data-ptr-copy[^>]*hidden/);
  // Asked for outright, the same language is simply answered.
  reset();
  responder = () => translated("hello", "en", 5);
  const explicit = await html("translate hello to english");
  assert.equal(attr(explicit, "state"), "done");
  assert.equal(field(explicit, "output"), "hello");
  // British English is English too.
  reset();
  responder = () => translated("colour", "en");
  assert.equal(attr(await html("translate colour", { locale: "en-GB" }), "state"), "same");
});

test("the empty translator presets the languages a search names", async () => {
  reset();
  const card = await html("english to spanish");
  assert.equal(calls.length, 0);
  assert.equal(attr(card, "state"), "empty");
  assert.equal(attr(card, "source"), "en");
  assert.equal(attr(card, "target"), "es");
  assert.equal(field(card, "input"), "");
  assert.equal(field(card, "output"), "");
  assert.match(card, /<option value="en" selected>English<\/option>[\s\S]*<option value="es" selected>Spanish<\/option>/);
  assert.match(card, /data-ptr-copy[^>]*hidden/);
  const plain = await html("translate", { locale: "fr-FR" });
  assert.equal(attr(plain, "target"), "fr");
  assert.equal(attr(plain, "auto"), "1");
  assert.equal(calls.length, 0);
});

test("with typing turned off the card is plain text and the empty translator never shows", async () => {
  reset({ interactive: "false" });
  responder = () => translated("Hola", "en");
  const card = await html("translate hello to spanish");
  assert.equal(attr(card, "mode"), "static");
  assert.doesNotMatch(card, /<textarea|<select|data-ptr-go|data-ptr-swap/);
  assert.equal(field(card, "source-label"), "English");
  assert.equal(field(card, "target-label"), "Spanish");
  assert.equal(field(card, "input"), "hello");
  assert.equal(field(card, "output"), "Hola");
  assert.match(card, /data-ptr-copy/);
  assert.ok(attr(card, "token"));
  assert.equal((await run("translate")).html, "");
  assert.equal((await run("english to spanish")).html, "");
});

test("the no-JS page gets a finished card without controls", async () => {
  reset();
  responder = () => translated("Hola", "en");
  const card = await html("translate hello to spanish", { nojs: true });
  assert.equal(attr(card, "state"), "done");
  assert.equal(attr(card, "mode"), "static");
  assert.doesNotMatch(card, /<textarea|<select|<button|data-ptr-token|data-ptr-url|data-ptr-msg/);
  assert.equal(field(card, "output"), "Hola");
  assert.equal(field(card, "source-label"), "English");
  assert.equal((await run("translate", { nojs: true })).html, "");
  // A text that needs no translating says how to name a language.
  reset();
  responder = () => translated("hello", "en");
  const same = await html("translate hello", { nojs: true });
  assert.equal(attr(same, "state"), "same");
  assert.equal(field(same, "output"), "hello");
  assert.match(field(same, "note"), /already in English\. Name a language/);
});

test("without plugin routes the slot waits for the translation itself", async () => {
  reset();
  slot.init({ template, fetch: fakeFetch, useCache });
  try {
    responder = () => translated("Hola", "en");
    const card = await html("translate hello to spanish");
    assert.equal(attr(card, "mode"), "static");
    assert.equal(attr(card, "url"), null);
    assert.equal(field(card, "output"), "Hola");
    assert.equal((await run("translate")).html, "");
  } finally {
    slot.init({ template, fetch: fakeFetch, apiBase: API_BASE, useCache });
  }
});

test("the route URL carries degoog's base path", async () => {
  reset();
  const before = process.env.DEGOOG_BASE_URL;
  try {
    process.env.DEGOOG_BASE_URL = "https://example.com/search/";
    assert.equal(attr(await html("translate"), "url"), `/search${API_BASE}/translate`);
    process.env.DEGOOG_BASE_URL = "/degoog";
    assert.equal(attr(await html("translate"), "url"), `/degoog${API_BASE}/translate`);
  } finally {
    if (before === undefined) delete process.env.DEGOOG_BASE_URL;
    else process.env.DEGOOG_BASE_URL = before;
  }
});

// ---------------------------------------------------------------- slow answers

test("a slow translation paints a pending card, and the route finishes it with the same request", async () => {
  reset();
  const gate = deferred();
  responder = async () => {
    await gate.promise;
    return translated("Hola", "en", 5);
  };
  const card = await html("translate hello to spanish");
  assert.equal(attr(card, "state"), "pending");
  assert.equal(field(card, "output"), "");
  assert.equal(field(card, "note"), "Translating…");
  assert.match(card, /data-ptr-output[^>]*aria-busy="true"/);
  assert.match(card, /data-ptr-copy[^>]*hidden/);
  assert.equal(calls.length, 1);

  // The second glance render and script.js both wait on the request that is already out.
  const second = html("translate hello to spanish");
  const answer = post({ token: attr(card, "token"), text: field(card, "input"), source: "", target: "es", locale: "en-US", auto: false });
  assert.equal(attr(await second, "state"), "pending");
  gate.resolve();
  const response = await answer;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true, text: "Hola", source: "en", sourceName: "English", targetName: "Spanish", same: false });
  assert.equal(calls.length, 1);
  assert.equal(_internals.state().inflight, 0);

  // Later renders come from the cache.
  assert.equal(attr(await html("translate hello to spanish"), "state"), "done");
  assert.equal(calls.length, 1);
});

test("without a script a slow translation says so, and a bare search shows nothing", async () => {
  reset({ bareMatch: "true" });
  const gate = deferred();
  responder = async () => {
    await gate.promise;
    return translated("Hola", "en");
  };
  const card = await html("translate hello to spanish", { nojs: true });
  assert.equal(attr(card, "state"), "error");
  assert.equal(field(card, "note"), "The translation took too long. Search again to retry.");
  assert.equal((await run("good evening in spanish", { nojs: true })).html, "");
  gate.resolve();
  await settle();
  assert.equal(_internals.state().inflight, 0);
});

// ---------------------------------------------------------------- cache

test("a translation is fetched once and then served from degoog's cache", async () => {
  reset();
  responder = () => translated("Hola", "en", 5);
  await run("translate hello to spanish");
  await run("translate hello to spanish");
  await run("translate hello into spanish", { locale: "de" });
  assert.equal(calls.length, 1);
  const bank = cacheBank.get("ext:proton-translate:translations");
  assert.equal(bank.size, 1);
  const [key, value] = [...bank][0];
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(value).value, { text: "Hola", source: "en" });
  // Another language, source, spelling or formality is another translation.
  await run("translate hello to french");
  await run("translate hello from english to spanish");
  await run("translate Hello to spanish");
  configure({ formality: "formal" });
  await run("translate hello to spanish");
  assert.equal(calls.length, 5);
  // After an hour the entry is stale.
  now += _internals.limits.cacheMs + 1000;
  await run("translate hello to spanish");
  assert.equal(calls.length, 6);
});

test("a cache that fails only costs another request", async () => {
  reset();
  const broken = { get: async () => Promise.reject(new Error("down")), set: async () => Promise.reject(new Error("down")) };
  slot.init({ template, fetch: fakeFetch, apiBase: API_BASE, useCache: () => broken });
  try {
    responder = () => translated("Hola", "en");
    assert.equal(field(await html("translate hello to spanish"), "output"), "Hola");
    assert.equal(field(await html("translate hello to spanish"), "output"), "Hola");
    assert.equal(calls.length, 2);
  } finally {
    slot.init({ template, fetch: fakeFetch, apiBase: API_BASE, useCache });
  }
});

// ---------------------------------------------------------------- failures

test("a rejected key pauses translations and tells only the admin why", async () => {
  reset();
  responder = () => refused(401, "invalid_key");
  const card = await html("translate hello to spanish");
  assert.equal(attr(card, "state"), "error");
  assert.equal(field(card, "note"), "Translation is unavailable right now.");
  assert.match(card, /data-ptr-kind="error"/);
  assert.equal(field(card, "output"), "");
  assert.equal(calls.length, 1);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes("hello"), "the warning names the search");
  assert.ok(!warnings[0].includes(KEY), "the warning names the key");

  // Nothing more is sent, and the admin sees the reason.
  const admin = await html("translate goodbye to spanish", { authenticated: true });
  assert.equal(field(admin, "note"), "Proton rejected the API key. Check it in the plugin’s settings.");
  assert.equal(calls.length, 1);
  assert.equal(warnings.length, 1);
  const viaRoute = await post({ token: token(), text: "goodbye", target: "es" }, { authenticated: true });
  assert.deepEqual(await viaRoute.json(), {
    ok: false,
    reason: "unavailable",
    message: "Proton rejected the API key. Check it in the plugin’s settings.",
  });
  assert.deepEqual(await (await post({ token: token(), text: "goodbye", target: "es" })).json(), { ok: false, reason: "unavailable" });
  assert.equal(calls.length, 1);

  // Ten minutes later, or with another key, it is tried again.
  now += 10 * 60 * 1000 + 1;
  responder = () => translated("Hola", "en");
  assert.equal(field(await html("translate hello to spanish"), "output"), "Hola");
  reset();
  responder = () => refused(401, "invalid_key");
  await run("translate hello to spanish");
  configure({ apiKey: "another-key" });
  responder = () => translated("Hola", "en");
  assert.equal(field(await html("translate hello to spanish"), "output"), "Hola");
  assert.equal(calls[1].options.headers.Authorization, "Bearer another-key");
});

test("a refusal of the old key doesn't pause a new one", async () => {
  reset();
  const gate = deferred();
  responder = async () => {
    await gate.promise;
    return refused(401, "invalid_key");
  };
  const card = await html("translate hello to spanish");
  assert.equal(attr(card, "state"), "pending");
  configure({ apiKey: "new-key" });
  gate.resolve();
  await settle();
  assert.equal(_internals.state().account.until, 0);
  responder = () => translated("Adiós", "en");
  assert.equal(field(await html("translate goodbye to spanish"), "output"), "Adiós");
  assert.equal(calls[1].options.headers.Authorization, "Bearer new-key");
});

test("an account without credit or access pauses the same way", async () => {
  for (const [status, code, message] of [
    [402, "insufficient_credit", "This Proton account is out of API credits."],
    [403, "access_denied", "This Proton account has no Lumo API access."],
  ]) {
    reset();
    responder = () => refused(status, code);
    const card = await html("translate hello to spanish", { authenticated: true });
    assert.equal(field(card, "note"), message);
    await run("translate goodbye to spanish");
    assert.equal(calls.length, 1, String(status));
  }
});

test("a rate limit or a server error is tried once more", async () => {
  reset();
  responder = (url, options, n) => (n === 1 ? refused(500, "internal_error") : translated("Hola", "en"));
  assert.equal(field(await html("translate hello to spanish"), "output"), "Hola");
  assert.equal(calls.length, 2);

  reset();
  responder = (url, options, n) => (n === 1 ? refused(429, "rate_limited") : translated("Hola", "en"));
  assert.equal(field(await html("translate hello to spanish"), "output"), "Hola");
  assert.equal(calls.length, 2);

  reset();
  responder = (url, options, n) => {
    if (n === 1) throw new Error("socket hang up");
    return translated("Hola", "en");
  };
  assert.equal(field(await html("translate hello to spanish"), "output"), "Hola");
  assert.equal(calls.length, 2);
});

test("a second rate limit backs off for a while", async () => {
  reset();
  responder = () => refused(429, "rate_limited");
  const card = await html("translate hello to spanish");
  assert.equal(field(card, "note"), "Too many translations right now. Try again in a minute.");
  assert.equal(calls.length, 2);
  await run("translate goodbye to spanish");
  assert.equal(calls.length, 2);
  now += 21_000;
  responder = () => translated("Adiós", "en");
  assert.equal(field(await html("translate goodbye to spanish"), "output"), "Adiós");
});

test("repeated server failures pause translations for five minutes", async () => {
  reset();
  responder = () => refused(503, "unavailable");
  for (const word of ["one", "two", "three"]) {
    assert.equal(field(await html(`translate ${word} to spanish`), "note"), "Translation is unavailable right now.");
  }
  assert.equal(calls.length, 6);
  await run("translate four to spanish");
  assert.equal(calls.length, 6);
  assert.ok(_internals.state().health.pausedUntil > now);
  now += 5 * 60 * 1000 + 1;
  responder = () => translated("cinco", "en");
  assert.equal(field(await html("translate five to spanish"), "output"), "cinco");
});

test("answers Proton can't mean are failures, not translations", async () => {
  const broken = [
    () => jsonResponse({ translations: [] }),
    () => jsonResponse({ translations: [{ text: 5 }] }),
    () => jsonResponse({ translations: [{ text: "   ", source: "en" }] }),
    () => jsonResponse({}),
    () => jsonResponse(null),
    () => new Response("<html>gateway</html>", { status: 200 }),
    () => null,
  ];
  for (const answer of broken) {
    reset();
    responder = answer;
    const card = await html("translate hello to spanish");
    assert.equal(attr(card, "state"), "error");
    assert.equal(field(card, "output"), "");
  }
});

test("a request Proton refuses outright is not sent again straight away", async () => {
  reset();
  responder = () => refused(400, "invalid_request");
  assert.equal(attr(await html("translate hello to spanish"), "state"), "error");
  assert.equal(attr(await html("translate hello to spanish"), "state"), "error");
  assert.equal(calls.length, 1);
  now += 31_000;
  await run("translate hello to spanish");
  assert.equal(calls.length, 2);

  reset();
  responder = () => refused(413, "text_too_long");
  assert.equal(field(await html("translate hello to spanish"), "note"), "That text is too long. The limit is 500 characters.");
});

test("an unknown source language from Proton is ignored", async () => {
  reset();
  responder = () => translated("Hola", "tlh");
  const card = await html("translate nuqneH to spanish");
  assert.equal(attr(card, "state"), "done");
  assert.equal(attr(card, "detected"), "");
  assert.equal(field(card, "note"), "");
  reset();
  responder = () => jsonResponse({ translations: [{ text: "Hola", source: null }] });
  assert.equal(field(await html("translate hello to spanish"), "output"), "Hola");
});

test("a bare search shows nothing when its translation fails or isn't needed", async () => {
  reset({ bareMatch: "true" });
  responder = () => refused(500, "internal_error");
  assert.equal((await run("good morning in italian")).html, "");
  reset({ bareMatch: "true" });
  responder = () => translated("Buongiorno", "en");
  assert.equal(field(await html("good morning in italian"), "output"), "Buongiorno");
});

test("execute never throws and needs a way to fetch", async () => {
  reset();
  for (const query of [null, undefined, 42, "", "hello"]) assert.deepEqual(await slot.execute(query, {}), { title: "", html: "" });
  assert.equal(attr((await slot.execute("translate hello to spanish")).html, "state"), "done");
  slot.init({ template, apiBase: API_BASE });
  try {
    assert.deepEqual(await slot.execute("translate hello to french", {}), { title: "", html: "" });
    // degoog also hands a fetch to every request.
    responder = () => translated("Bonjour", "en");
    assert.equal(attr((await slot.execute("translate hello to french", { fetch: fakeFetch })).html, "state"), "done");
  } finally {
    slot.init({ template, fetch: fakeFetch, apiBase: API_BASE, useCache });
  }
});

// ---------------------------------------------------------------- budgets

test("the daily character limit stops requests and failed ones cost nothing", async () => {
  reset({ dailyChars: "12" });
  responder = () => translated("uno", "en", 5);
  assert.equal(attr(await html("translate hello to spanish"), "state"), "done");
  assert.equal(_internals.state().day.used, 5);
  responder = () => refused(500, "internal_error");
  await run("translate seven! to spanish");
  assert.equal(_internals.state().day.used, 5, "a failed request was billed");
  now += 6 * 60 * 1000;
  responder = () => translated("mundo", "en", 5);
  await run("translate world to spanish");
  assert.equal(_internals.state().day.used, 10);
  const before = calls.length;
  const card = await html("translate abc to spanish");
  assert.equal(attr(card, "state"), "error");
  assert.equal(field(card, "note"), "Today’s translation limit has been reached.");
  assert.equal(calls.length, before);
  // A cached translation costs nothing, so it still shows.
  assert.equal(attr(await html("translate hello to spanish"), "state"), "done");
  // The next day (UTC) starts from zero.
  now += 24 * 3600 * 1000;
  responder = () => translated("abc", "en", 3);
  assert.equal(attr(await html("translate abc to spanish"), "state"), "done");
  assert.equal(_internals.state().day.used, 3);
});

test("what was spent today survives a restart", async () => {
  reset({ dailyChars: "8" });
  responder = () => translated("uno", "en", 5);
  await run("translate hello to spanish");
  const saved = cacheBank.get("ext:proton-translate:budget");
  assert.deepEqual([...saved.keys()], ["day:2026-12-01"]);
  assert.equal(JSON.parse(saved.get("day:2026-12-01")).value, 5);
  // A restart loses the module's memory but not degoog's cache.
  _internals.clearState();
  _internals.setClock({ now: () => now, sleep: async () => {} });
  configure({ dailyChars: "8" });
  const before = calls.length;
  assert.equal(field(await html("translate world to french"), "note"), "Today’s translation limit has been reached.");
  assert.equal(calls.length, before);
});

test("Proton's own count corrects the estimate, and 0 turns the limit off", async () => {
  reset({ dailyChars: "100" });
  responder = () => translated("…", "ja", 11);
  await run("translate こんにちは、元気ですか to english");
  assert.equal(_internals.state().day.used, 11);
  // Without a count the characters of the text are billed.
  responder = () => translated("…", "ja");
  await run("translate 👋🏽 hi to german");
  assert.equal(_internals.state().day.used, 11 + Array.from("👋🏽 hi").length);
  reset({ dailyChars: "0" });
  responder = () => translated("…", "en", 400);
  await run(`translate ${"word ".repeat(80).trim()} to german`);
  assert.equal(attr(await html("translate more words to german"), "state"), "done");
});

test("one visitor and all visitors together have a per-minute limit", async () => {
  reset();
  let n = 0;
  responder = () => translated(`t${(n += 1)}`, "en", 1);
  const ask = (i, ip) => html(`translate word${i} to spanish`, { clientIp: ip });
  for (let i = 0; i < _internals.limits.visitorPerMinute; i += 1) assert.equal(attr(await ask(i, "198.51.100.1"), "state"), "done");
  const refusedCard = await ask(99, "198.51.100.1");
  assert.equal(field(refusedCard, "note"), "Too many translations right now. Try again in a minute.");
  assert.equal(calls.length, _internals.limits.visitorPerMinute);
  // Someone else still gets through, and so does the first visitor a minute later.
  assert.equal(attr(await ask(100, "198.51.100.2"), "state"), "done");
  // The route counts a visitor by the token their panel carried.
  const viaRoute = await post({ token: token("198.51.100.1"), text: "word101", target: "es" });
  assert.deepEqual(await viaRoute.json(), { ok: false, reason: "busy" });
  now += 61_000;
  assert.equal(attr(await ask(102, "198.51.100.1"), "state"), "done");

  reset();
  for (let i = 0; i < _internals.limits.requestsPerMinute; i += 1) assert.equal(attr(await ask(i, `198.51.100.${i}`), "state"), "done");
  assert.equal(attr(await ask(500, "192.0.2.1"), "state"), "error");
  assert.equal(calls.length, _internals.limits.requestsPerMinute);
  now += 61_000;
  assert.equal(attr(await ask(501, "192.0.2.1"), "state"), "done");
});

test("only a few requests are out at once", async () => {
  reset();
  const gate = deferred();
  responder = async () => {
    await gate.promise;
    return translated("…", "en", 1);
  };
  const cards = [];
  for (let i = 0; i < _internals.limits.maxActive; i += 1) cards.push(html(`translate word${i} to spanish`, { clientIp: `192.0.2.${i}` }));
  for (const card of await Promise.all(cards)) assert.equal(attr(card, "state"), "pending");
  assert.equal(_internals.state().active, _internals.limits.maxActive);
  const extra = await html("translate extra to spanish", { clientIp: "192.0.2.99" });
  assert.equal(field(extra, "note"), "Too many translations right now. Try again in a minute.");
  assert.equal(calls.length, _internals.limits.maxActive);
  gate.resolve();
  await settle();
  assert.equal(_internals.state().active, 0);
});

// ---------------------------------------------------------------- tokens and the route

test("tokens are bound to a visitor and expire", () => {
  reset();
  const visitor = _internals.visitorTag("203.0.113.7");
  assert.match(visitor, /^[\w-]{10}$/);
  assert.notEqual(visitor, _internals.visitorTag("203.0.113.8"));
  assert.equal(_internals.visitorTag(""), "");
  assert.equal(_internals.visitorTag(undefined), "");
  const issued = _internals.issueToken(visitor, now);
  assert.equal(_internals.checkToken(issued, now), visitor);
  assert.equal(_internals.checkToken(issued, now + _internals.limits.tokenTtlMs - 1), visitor);
  assert.equal(_internals.checkToken(issued, now + _internals.limits.tokenTtlMs + 1), null);
  assert.equal(_internals.checkToken(_internals.issueToken("", now), now), "");
  const [who, expires, mac] = issued.split(".");
  const forged = [
    `${_internals.visitorTag("203.0.113.8")}.${expires}.${mac}`,
    `${who}.${(parseInt(expires, 36) + 1).toString(36)}.${mac}`,
    `${who}.${expires}.${mac.slice(0, -1)}${mac.endsWith("A") ? "B" : "A"}`,
    `${who}.${expires}`,
    "",
    null,
    undefined,
    42,
    {},
    "a.b.c",
  ];
  for (const bad of forged) assert.equal(_internals.checkToken(bad, now), null, String(bad));
  assert.ok(!issued.includes("203.0.113.7"));
});

test("the route translates what a visitor typed", async () => {
  reset();
  responder = () => translated("Guten Morgen\nWelt", "en", 18);
  const response = await post({ token: token(), text: "  Good morning\r\nworld  ", source: "", target: "DE", locale: "de-DE", auto: false });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/json/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(await response.json(), {
    ok: true,
    text: "Guten Morgen\nWelt",
    source: "en",
    sourceName: "Englisch",
    targetName: "Deutsch",
    same: false,
  });
  assert.deepEqual(calls[0].body, { texts: ["Good morning\nworld"], target: "de" });
  // A chosen source language is sent, and named instead of the detected one.
  responder = () => translated("Bonjour", "en");
  const named = await (await post({ token: token(), text: "Hello", source: "en-gb", target: "fr", locale: "en" })).json();
  assert.equal(calls[1].body.source, "en-GB");
  assert.equal(named.sourceName, "British English");
  // A default target that matches the text is reported, so the card can ask for another language.
  responder = () => translated("Hello", "en");
  const same = await (await post({ token: token(), text: "Hello there", target: "en", locale: "en", auto: true })).json();
  assert.equal(same.same, true);
  const chosen = await (await post({ token: token(), text: "Hello there", target: "en", locale: "en", auto: false })).json();
  assert.equal(chosen.same, false);
  assert.equal(calls.length, 3);
});

test("the route refuses requests without a panel's token", async () => {
  reset();
  const expect = async (response, status, reason) => {
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { ok: false, reason });
  };
  await expect(await post({ text: "hello", target: "de" }), 403, "expired");
  await expect(await post({ token: "x.y.z", text: "hello", target: "de" }), 403, "expired");
  const old = _internals.issueToken(_internals.visitorTag("203.0.113.7"), now - _internals.limits.tokenTtlMs - 1);
  await expect(await post({ token: old, text: "hello", target: "de" }), 403, "expired");
  // Forms and plain-text posts, which other sites can send without asking, are refused before anything is read.
  await expect(await post(JSON.stringify({ token: token(), text: "hello", target: "de" }), { headers: { "Content-Type": "text/plain" } }), 415, "unavailable");
  await expect(
    await post(new URLSearchParams({ token: token(), text: "hello", target: "de" }).toString(), {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    }),
    415,
    "unavailable",
  );
  await expect(await post("{not json"), 400, "unavailable");
  await expect(await post("[]"), 403, "expired");
  await expect(await post("null"), 400, "unavailable");
  await expect(await post({ token: token(), text: "hello", target: "klingon" }), 400, "unavailable");
  await expect(await post({ token: token(), text: "hello", target: "de", source: "klingon" }), 400, "unavailable");
  await expect(await post({ token: token(), text: "", target: "de" }), 400, "unavailable");
  await expect(await post({ token: token(), text: "12345 !!", target: "de" }), 400, "unavailable");
  await expect(await post({ token: token(), text: 5, target: "de" }), 400, "unavailable");
  await expect(await post({ token: token(), text: "a".repeat(501), target: "de" }), 413, "tooLong");
  await expect(await post({ token: token(), text: "a".repeat(_internals.limits.bodyLimit), target: "de" }), 413, "tooLong");
  assert.equal(calls.length, 0);
  // Without a key the route is closed.
  configure({ apiKey: "" });
  await expect(await post({ token: token(), text: "hello", target: "de" }), 503, "unavailable");
  assert.equal(calls.length, 0);
});

test("a body that lies about its size is cut off", async () => {
  reset();
  const big = JSON.stringify({ token: token(), text: "a".repeat(_internals.limits.bodyLimit * 2), target: "de" });
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(big));
      controller.close();
    },
  });
  const request = new Request(`http://degoog.test${API_BASE}/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: stream,
    duplex: "half",
  });
  const response = await route.handler(request, { authenticated: false });
  assert.equal(response.status, 413);
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------- locales

const keysOf = (value, prefix = "") =>
  Object.entries(value).flatMap(([key, inner]) =>
    inner && typeof inner === "object" ? keysOf(inner, `${prefix}${key}.`) : [`${prefix}${key}`],
  );

test("every locale has the same keys as English", () => {
  const expected = keysOf(locales.en).sort();
  for (const lang of LOCALES) assert.deepEqual(keysOf(locales[lang]).sort(), expected, lang);
  for (const lang of LOCALES) assert.deepEqual(Object.keys(locales[lang]), ["ptr"], lang);
});

test("the locale files describe every setting and keep their placeholders", () => {
  for (const item of slot.settingsSchema) {
    assert.equal(locales.en.ptr.settings[item.key].label.replace(/[“”]/g, '"'), item.label, item.key);
    assert.equal(
      locales.en.ptr.settings[item.key].description.replace(/[“”]/g, '"').replace(/’/g, "'"),
      item.description,
      item.key,
    );
  }
  assert.equal(locales.en.ptr.description.replace(/[“”]/g, '"'), slot.description);
  for (const lang of LOCALES) {
    const bank = locales[lang].ptr;
    assert.match(bank.labels.detected, /\{language\}/, lang);
    assert.match(bank.status.same, /\{language\}/, lang);
    assert.match(bank.status.sameStatic, /\{language\}/, lang);
    assert.match(bank.status.tooLong, /\{max\}/, lang);
    for (const key of keysOf(bank)) assert.ok(String(lookup(bank, key)).trim(), `${lang}: ${key}`);
  }
});
