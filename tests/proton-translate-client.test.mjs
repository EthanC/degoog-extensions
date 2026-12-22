import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const pluginDir = path.resolve("plugins/proton-translate");
const SCRIPT = await readFile(path.join(pluginDir, "script.js"), "utf8");
const template = await readFile(path.join(pluginDir, "template.html"), "utf8");
const en = JSON.parse(await readFile(path.join(pluginDir, "locales", "en.json"), "utf8"));

const lookup = (bank, key) =>
  key.split(".").reduce((cur, part) => (cur && typeof cur === "object" ? cur[part] : undefined), bank);

const translate = (key, vars) => {
  const value = lookup(en, key);
  if (typeof value !== "string") return key;
  if (!vars) return value;
  return value.replace(/\{([^}]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match));
};

// ---------------------------------------------------------------- the server side, for real markup

const API_BASE = "/api/plugin/test-proton-translate";
const { slot, _internals } = await import(pathToFileURL(path.join(pluginDir, "index.js")).href);
let serverAnswer = null;
const serverFetch = async () => serverAnswer();
slot.t = (key, vars) => translate(key, vars);
slot.init({ template, fetch: serverFetch, apiBase: API_BASE });
const defaults = Object.fromEntries(slot.settingsSchema.map((field) => [field.key, field.default]));

const proton = (text, source = "en") => () =>
  new Response(JSON.stringify({ translations: [{ text, source }], usage: { characters: 5 } }), { status: 200 });

/** The card degoog would insert for a search. `answer` is what Proton says, or null for a slow answer. */
const render = async (query, { answer = proton("Hola"), settings = {}, context = {} } = {}) => {
  _internals.clearState();
  _internals.setWaits({ paint: 30, full: 60 });
  slot.configure({ ...defaults, apiKey: "test-key", ...settings });
  let release = () => {};
  serverAnswer =
    answer ??
    (() =>
      new Promise((resolve) => {
        release = () => resolve(proton("late")());
      }));
  const { html } = await slot.execute(query, { locale: "en-US", clientIp: "203.0.113.7", ...context });
  release();
  await new Promise((resolve) => setTimeout(resolve, 5));
  return html;
};

// ---------------------------------------------------------------- a small DOM

const kebab = (key) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

const matchesSelector = (el, selector) => {
  const attr = selector.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
  if (!attr) throw new Error(`unsupported selector ${selector}`);
  if (!el.attributes.has(attr[1])) return false;
  return attr[2] === undefined || el.attributes.get(attr[1]) === attr[2];
};

class FakeElement {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.nodeType = 1;
    this.attributes = new Map(Object.entries(attrs));
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.ownText = "";
    this.style = {};
    this.dataset = new Proxy(
      {},
      {
        get: (_, key) => this.attributes.get(`data-${kebab(String(key))}`),
        set: (_, key, value) => {
          this.attributes.set(`data-${kebab(String(key))}`, String(value));
          return true;
        },
      },
    );
    const classes = () => new Set((this.attributes.get("class") || "").split(/\s+/).filter(Boolean));
    this.classList = {
      contains: (name) => classes().has(name),
      add: (name) => this.attributes.set("class", [...classes().add(name)].join(" ")),
      remove: (name) => {
        const next = classes();
        next.delete(name);
        this.attributes.set("class", [...next].join(" "));
      },
    };
  }

  get hidden() {
    return this.attributes.has("hidden");
  }

  set hidden(value) {
    if (value) this.attributes.set("hidden", "");
    else this.attributes.delete("hidden");
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this.children.forEach((child) => {
      child.parentElement = null;
    });
    this.children = [];
    this.ownText = String(value);
  }

  // A textarea's value starts as its text, a select's as its selected option.
  get value() {
    if (this.tagName === "TEXTAREA") return this.typed ?? this.textContent;
    if (this.tagName === "SELECT") {
      if (this.chosen !== undefined) return this.chosen;
      const options = this.children.filter((child) => child.tagName === "OPTION");
      const selected = options.find((option) => option.attributes.has("selected")) ?? options[0];
      return selected ? selected.attributes.get("value") ?? "" : "";
    }
    return this.typed;
  }

  set value(next) {
    if (this.tagName === "SELECT") {
      // Like a browser, a select only takes the value of one of its options.
      const known = this.children.some((child) => child.tagName === "OPTION" && child.attributes.get("value") === String(next));
      if (known) this.chosen = String(next);
      return;
    }
    this.typed = String(next);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }

  select() {}

  get isConnected() {
    let node = this;
    while (node.parentElement) node = node.parentElement;
    return node.isRoot === true;
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  dispatch(type, event = {}) {
    const record = { prevented: false, stopped: false };
    for (const fn of this.listeners.get(type) ?? []) {
      fn({
        preventDefault() {
          record.prevented = true;
        },
        stopPropagation() {
          record.stopped = true;
        },
        ...event,
      });
    }
    return record;
  }
}

const decode = (text) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#123;/g, "{")
    .replace(/&amp;/g, "&");

// Enough HTML parsing for the plugin's own well-formed markup.
const parseCard = (html) => {
  const holder = new FakeElement("div");
  const stack = [holder];
  for (const match of html.matchAll(/<(\/?)([a-z0-9]+)((?:[^>"]|"[^"]*")*)>|([^<]+)/gi)) {
    const [, closing, tag, rawAttrs, text] = match;
    const current = stack[stack.length - 1];
    if (text !== undefined) {
      if (text.trim()) current.ownText += decode(text);
      continue;
    }
    if (closing) {
      stack.pop();
      continue;
    }
    const attrs = {};
    for (const attr of rawAttrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[attr[1]] = decode(attr[2] ?? "");
    const el = new FakeElement(tag, attrs);
    current.appendChild(el);
    stack.push(el);
  }
  return holder.children[0];
};

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const createEnvironment = ({ clipboard = true } = {}) => {
  const root = new FakeElement("html");
  root.isRoot = true;
  const body = root.appendChild(new FakeElement("body"));
  const clock = { now: Date.parse("2026-12-01T12:00:00Z") };
  let nextTimer = 1;
  const timeouts = new Map();
  const windowListeners = new Map();
  const observers = [];
  const copied = [];
  const execCommands = [];
  const requests = [];

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }

    observe() {}

    disconnect() {}
  }

  class FakeDate extends Date {
    static now() {
      return clock.now;
    }
  }

  const fetch = (url, options) => {
    const request = { url, options, body: JSON.parse(options.body) };
    request.promise = new Promise((resolve, reject) => {
      request.resolve = resolve;
      request.reject = reject;
    });
    requests.push(request);
    return request.promise;
  };

  const window = {
    setTimeout: (fn, ms) => {
      const id = nextTimer++;
      timeouts.set(id, { fn, ms, at: clock.now + ms });
      return id;
    },
    clearTimeout: (id) => void timeouts.delete(id),
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
  };
  const document = {
    nodeType: 9,
    readyState: "complete",
    documentElement: root,
    body,
    createElement: (tag) => new FakeElement(tag),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    addEventListener: () => {},
    execCommand: (command) => {
      execCommands.push(command);
      return true;
    },
  };
  const navigator = clipboard ? { clipboard: { writeText: async (text) => void copied.push(text) } } : {};
  const context = vm.createContext({
    window,
    document,
    navigator,
    fetch,
    Node: { ELEMENT_NODE: 1, DOCUMENT_NODE: 9 },
    MutationObserver: FakeMutationObserver,
    AbortController,
    Date: FakeDate,
    JSON,
    Object,
    String,
    Number,
    WeakMap,
    Promise,
    console,
  });

  const answer = async (request, data, status = 200) => {
    request.resolve({ status, json: async () => data });
    await flush();
  };

  return {
    root,
    body,
    clock,
    requests,
    copied,
    execCommands,
    timeouts,
    // degoog serves script.js wrapped like this.
    start: () => vm.runInContext(`(function(t){const __PLUGIN_ID__="test-proton-translate";${SCRIPT}\n})(function(key){return key;})`, context),
    add: (html) => {
      const card = parseCard(html);
      body.appendChild(card);
      for (const observer of observers) observer.callback([{ addedNodes: [card], removedNodes: [] }]);
      return card;
    },
    answer,
    ok: (request, data = {}) =>
      answer(request, { ok: true, text: "Hola", source: "en", sourceName: "English", targetName: "Spanish", same: false, ...data }),
    advance: (ms) => {
      clock.now += ms;
      for (const [id, timer] of [...timeouts]) {
        if (timer.at > clock.now) continue;
        timeouts.delete(id);
        timer.fn();
      }
    },
    fire: (type, event = {}) => {
      for (const fn of windowListeners.get(type) ?? []) fn(event);
    },
  };
};

const part = (card, name) => card.querySelector(`[data-ptr-${name}]`);
const text = (card, name) => part(card, name).textContent;

const PENDING = await render("translate hello to spanish", { answer: null });
const DONE = await render("translate hello to spanish");
const EMPTY = await render("english to spanish");
const SETUP = await render("translate hello to spanish", { settings: { apiKey: "" }, context: { authenticated: true } });

// ---------------------------------------------------------------- tests

test("the fixtures are the cards the server renders", () => {
  assert.match(PENDING, /data-ptr-state="pending"/);
  assert.match(DONE, /data-ptr-state="done"/);
  assert.match(EMPTY, /data-ptr-state="empty"/);
  assert.match(SETUP, /data-ptr-state="setup"/);
});

test("the note about a missing key mounts and does nothing", () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(SETUP);
  assert.equal(card.dataset.ptrMounted, "1");
  assert.equal(card.dataset.ptrState, "setup");
  assert.match(text(card, "note"), /^No API key is set/);
  assert.equal(env.requests.length, 0);
  assert.equal(env.timeouts.size, 0);
  // A page restored from the back-forward cache leaves it alone too.
  env.fire("pagehide", { persisted: true });
  env.fire("pageshow", { persisted: true });
  assert.equal(env.requests.length, 0);
  assert.match(text(card, "note"), /^No API key is set/);
});

test("a pending card asks the route for its translation and shows it", async () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(PENDING);
  assert.equal(card.dataset.ptrMounted, "1");
  assert.equal(env.requests.length, 1);
  const [request] = env.requests;
  assert.equal(request.url, `${API_BASE}/translate`);
  assert.equal(request.options.method, "POST");
  assert.equal(request.options.credentials, "same-origin");
  assert.equal(request.options.headers["Content-Type"], "application/json");
  assert.deepEqual(request.body, {
    token: card.dataset.ptrToken,
    text: "hello",
    source: "",
    target: "es",
    locale: "en-US",
    auto: false,
  });
  assert.equal(_internals.checkToken(request.body.token), _internals.visitorTag("203.0.113.7"));
  assert.equal(text(card, "note"), "Translating…");
  assert.equal(part(card, "output").getAttribute("aria-busy"), "true");

  await env.ok(request);
  assert.equal(card.dataset.ptrState, "done");
  assert.equal(text(card, "output"), "Hola");
  assert.equal(part(card, "output").getAttribute("aria-busy"), null);
  assert.equal(part(card, "output").getAttribute("lang"), "es");
  assert.equal(part(card, "copy").hidden, false);
  assert.equal(text(card, "note"), "Detected: English");
  assert.equal(card.dataset.ptrDetected, "en");
  assert.equal(env.timeouts.size, 0);
});

test("finished and empty cards send nothing on their own", () => {
  const env = createEnvironment();
  env.start();
  env.add(DONE);
  env.add(EMPTY);
  assert.equal(env.requests.length, 0);
});

test("cards already on the page are mounted once", () => {
  const env = createEnvironment();
  const card = parseCard(PENDING);
  env.body.appendChild(card);
  env.start();
  assert.equal(env.requests.length, 1);
  // The second glance render adds the same markup again; this card is left alone.
  env.fire("pageshow", { persisted: false });
  assert.equal(env.requests.length, 1);
});

test("each failure shows its own message", async () => {
  const cases = [
    [{ ok: false, reason: "busy" }, 200, "Too many translations right now. Try again in a minute."],
    [{ ok: false, reason: "limit" }, 200, "Today’s translation limit has been reached."],
    [{ ok: false, reason: "tooLong" }, 413, "That text is too long. The limit is 500 characters."],
    [{ ok: false, reason: "expired" }, 403, "This panel has expired. Search again to translate."],
    [{ ok: false, reason: "unavailable" }, 200, "Translation is unavailable right now."],
    [{ ok: false, reason: "something new" }, 200, "Translation is unavailable right now."],
    [{ error: "Rate limit exceeded" }, 429, "Too many translations right now. Try again in a minute."],
    [null, 502, "Translation is unavailable right now."],
    [{ ok: true }, 200, "Translation is unavailable right now."],
    [{ ok: false, reason: "unavailable", message: "Proton rejected the API key." }, 200, "Proton rejected the API key."],
  ];
  for (const [data, status, expected] of cases) {
    const env = createEnvironment();
    env.start();
    const card = env.add(PENDING);
    await env.answer(env.requests[0], data, status);
    assert.equal(card.dataset.ptrState, "error", expected);
    assert.equal(text(card, "note"), expected);
    assert.equal(part(card, "note").dataset.ptrKind, "error");
    assert.equal(text(card, "output"), "");
    assert.equal(part(card, "copy").hidden, true);
    assert.equal(part(card, "output").getAttribute("aria-busy"), null);
  }
});

test("a request that fails or never answers ends as unavailable", async () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(PENDING);
  env.requests[0].reject(new Error("network"));
  await flush();
  assert.equal(text(card, "note"), "Translation is unavailable right now.");

  const slow = createEnvironment();
  slow.start();
  const waiting = slow.add(PENDING);
  slow.advance(29_000);
  assert.equal(waiting.dataset.ptrState, "pending");
  slow.advance(2_000);
  assert.equal(waiting.dataset.ptrState, "error");
  assert.equal(slow.requests[0].options.signal.aborted, true);
  // An answer after that changes nothing.
  await slow.ok(slow.requests[0]);
  assert.equal(waiting.dataset.ptrState, "error");
});

test("a text already in the visitor's language asks for another one", async () => {
  const html = await render("translate hello", { answer: null });
  const env = createEnvironment();
  env.start();
  const card = env.add(html);
  assert.equal(env.requests[0].body.auto, true);
  assert.equal(env.requests[0].body.target, "en");
  await env.ok(env.requests[0], { text: "hello", targetName: "English", same: true });
  assert.equal(card.dataset.ptrState, "same");
  assert.equal(text(card, "output"), "");
  assert.equal(text(card, "note"), "This text is already in English. Choose another language.");
  assert.equal(part(card, "note").dataset.ptrKind, "");
  assert.equal(part(card, "copy").hidden, true);

  // Picking a language translates, and that choice is no longer the default.
  part(card, "target").value = "fr";
  part(card, "target").dispatch("change");
  assert.equal(env.requests.length, 2);
  assert.equal(env.requests[1].body.target, "fr");
  assert.equal(env.requests[1].body.auto, false);
});

test("the Translate button sends what is in the box", async () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(EMPTY);
  part(card, "input").value = "  Good morning\r\neveryone  ";
  part(card, "input").dispatch("input");
  assert.equal(env.requests.length, 0, "typing alone must not send anything");
  part(card, "go").dispatch("click");
  assert.equal(env.requests.length, 1);
  assert.deepEqual(env.requests[0].body, {
    token: card.dataset.ptrToken,
    text: "Good morning\neveryone",
    source: "en",
    target: "es",
    locale: "en-US",
    auto: false,
  });
  assert.equal(card.dataset.ptrState, "pending");
  await env.ok(env.requests[0], { text: "Buenos días\na todos" });
  assert.equal(text(card, "output"), "Buenos días\na todos");
  // The source language was chosen, so nothing was "detected".
  assert.equal(text(card, "note"), "");
});

test("Ctrl+Enter and Cmd+Enter translate, and typing never reaches the page's shortcuts", () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(EMPTY);
  const input = part(card, "input");
  input.value = "hello";
  let record = input.dispatch("keydown", { key: "Enter" });
  assert.equal(env.requests.length, 0);
  assert.equal(record.stopped, true);
  assert.equal(record.prevented, false);
  record = input.dispatch("keydown", { key: "/" });
  assert.equal(record.stopped, true);
  record = input.dispatch("keydown", { key: "Enter", ctrlKey: true });
  assert.equal(record.prevented, true);
  assert.equal(env.requests.length, 1);
  input.dispatch("keydown", { key: "Enter", metaKey: true });
  assert.equal(env.requests.length, 2);
});

test("a newer request replaces an older one", async () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(EMPTY);
  const input = part(card, "input");
  input.value = "one";
  part(card, "go").dispatch("click");
  input.value = "two";
  part(card, "go").dispatch("click");
  assert.equal(env.requests.length, 2);
  assert.equal(env.requests[0].options.signal.aborted, true);
  assert.equal(env.requests[1].options.signal.aborted, false);
  await env.ok(env.requests[0], { text: "uno" });
  assert.equal(card.dataset.ptrState, "pending");
  assert.equal(text(card, "output"), "");
  await env.ok(env.requests[1], { text: "dos" });
  assert.equal(text(card, "output"), "dos");
  assert.equal(env.timeouts.size, 0);
});

test("changing a language translates again", async () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(DONE);
  part(card, "target").value = "de";
  part(card, "target").dispatch("change");
  assert.equal(env.requests.length, 1);
  assert.equal(env.requests[0].body.target, "de");
  assert.equal(env.requests[0].body.source, "");
  await env.ok(env.requests[0], { text: "Hallo", targetName: "German" });
  assert.equal(part(card, "output").getAttribute("lang"), "de");
  part(card, "source").value = "en-GB";
  part(card, "source").dispatch("change");
  assert.equal(env.requests[1].body.source, "en-GB");
  await env.ok(env.requests[1], { text: "Hallo", sourceName: "British English" });
  assert.equal(text(card, "note"), "");
  // An option the menu doesn't have is not sent.
  part(card, "target").value = "klingon";
  assert.equal(part(card, "target").value, "de");
});

test("swapping turns the translation into the text", async () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(DONE);
  assert.equal(part(card, "source").value, "");
  part(card, "swap").dispatch("click");
  // English was detected, so it becomes the target.
  assert.equal(part(card, "source").value, "es");
  assert.equal(part(card, "target").value, "en");
  assert.equal(part(card, "input").value, "Hola");
  assert.equal(env.requests.length, 1);
  assert.deepEqual(
    { text: env.requests[0].body.text, source: env.requests[0].body.source, target: env.requests[0].body.target },
    { text: "Hola", source: "es", target: "en" },
  );
  await env.ok(env.requests[0], { text: "Hello", source: "es", sourceName: "Spanish", targetName: "English" });
  assert.equal(text(card, "output"), "Hello");

  // With nothing detected and no source chosen there is nothing to swap with.
  const fresh = createEnvironment();
  fresh.start();
  const plain = fresh.add(await render("translate"));
  part(plain, "swap").dispatch("click");
  assert.equal(part(plain, "source").value, "");
  assert.equal(fresh.requests.length, 0);
});

test("an emptied or overlong box sends nothing", () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(DONE);
  const input = part(card, "input");
  input.value = "   ";
  input.dispatch("input");
  assert.equal(card.dataset.ptrState, "empty");
  assert.equal(text(card, "output"), "");
  assert.equal(text(card, "note"), "");
  assert.equal(part(card, "copy").hidden, true);
  input.value = "a".repeat(501);
  part(card, "go").dispatch("click");
  assert.equal(text(card, "note"), "That text is too long. The limit is 500 characters.");
  assert.equal(part(card, "note").dataset.ptrKind, "error");
  assert.equal(env.requests.length, 0);
});

test("copy puts the translation on the clipboard and resets its label", async () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(DONE);
  const button = part(card, "copy");
  const record = button.dispatch("click");
  assert.equal(record.prevented, true);
  await flush();
  assert.deepEqual(env.copied, ["Hola"]);
  assert.equal(button.getAttribute("aria-label"), "Copied");
  assert.equal(button.getAttribute("title"), "Copied");
  assert.equal(button.classList.contains("ptr-copy--done"), true);
  // A second click must not make "Copied" the label to return to.
  env.advance(600);
  button.dispatch("click");
  await flush();
  env.advance(1100);
  assert.equal(button.getAttribute("aria-label"), "Copied");
  env.advance(200);
  assert.equal(button.getAttribute("aria-label"), "Copy translation");
  assert.equal(button.getAttribute("title"), "Copy translation");
  assert.equal(button.classList.contains("ptr-copy--done"), false);
  assert.equal(env.timeouts.size, 0);
});

test("copy falls back to a hidden textarea on plain-HTTP pages", async () => {
  const env = createEnvironment({ clipboard: false });
  env.start();
  const card = env.add(DONE);
  part(card, "copy").dispatch("click");
  await flush();
  assert.deepEqual(env.execCommands, ["copy"]);
  assert.equal(env.body.querySelectorAll("[readonly]").length, 0, "the helper textarea was left behind");
  assert.equal(part(card, "copy").getAttribute("aria-label"), "Copied");
});

test("what a visitor did survives the second render of the search", async () => {
  const env = createEnvironment();
  env.start();
  const first = env.add(DONE);
  part(first, "input").value = "good night";
  part(first, "input").dispatch("input");
  part(first, "target").value = "it";
  part(first, "target").dispatch("change");
  await env.ok(env.requests[0], { text: "Buonanotte", targetName: "Italian" });
  assert.equal(text(first, "output"), "Buonanotte");

  // degoog replaces the panel with a fresh render of the same search.
  first.remove();
  const second = env.add(DONE);
  assert.equal(part(second, "input").value, "good night");
  assert.equal(part(second, "target").value, "it");
  assert.equal(text(second, "output"), "Buonanotte");
  assert.equal(text(second, "note"), "Detected: English");
  assert.equal(second.dataset.ptrState, "done");
  assert.equal(env.requests.length, 1);

  // A request that was still out is sent again for the new card.
  part(second, "input").value = "good day";
  part(second, "go").dispatch("click");
  second.remove();
  const third = env.add(DONE);
  assert.equal(env.requests.length, 3);
  assert.equal(env.requests[2].body.text, "good day");
  await env.ok(env.requests[2], { text: "Buongiorno" });
  assert.equal(text(third, "output"), "Buongiorno");
});

test("a card nobody touched, another search or an old memory is not restored", async () => {
  const env = createEnvironment();
  env.start();
  const untouched = env.add(DONE);
  untouched.remove();
  const again = env.add(DONE);
  assert.equal(part(again, "input").value, "hello");

  part(again, "input").value = "changed";
  part(again, "input").dispatch("input");
  again.remove();
  const other = env.add(await render("translate goodbye to spanish", { answer: proton("Adiós") }));
  assert.equal(part(other, "input").value, "goodbye");
  assert.equal(text(other, "output"), "Adiós");

  env.clock.now += 11 * 60 * 1000;
  const late = env.add(DONE);
  assert.equal(part(late, "input").value, "hello");

  // A second panel for the same search, next to one that is still there, starts fresh.
  part(late, "input").value = "edited";
  part(late, "input").dispatch("input");
  const beside = env.add(DONE);
  assert.equal(part(beside, "input").value, "hello");
  assert.equal(part(late, "input").value, "edited");
});

test("a card without the text box still fills itself in", async () => {
  const html = await render("translate hello to spanish", { answer: null, settings: { interactive: "false" } });
  assert.match(html, /data-ptr-mode="static"/);
  const env = createEnvironment();
  env.start();
  const card = env.add(html);
  assert.equal(env.requests.length, 1);
  assert.equal(env.requests[0].body.text, "hello");
  assert.equal(env.requests[0].body.target, "es");
  assert.equal(text(card, "source-label"), "Detect language");
  await env.ok(env.requests[0]);
  assert.equal(text(card, "output"), "Hola");
  assert.equal(text(card, "source-label"), "English");
  assert.equal(text(card, "note"), "");

  // Already in the visitor's language: the text stays, with a hint to name a language.
  const sameHtml = await render("translate hello", { answer: null, settings: { interactive: "false" } });
  const same = createEnvironment();
  same.start();
  const sameCard = same.add(sameHtml);
  await same.ok(same.requests[0], { text: "hello", targetName: "English", same: true });
  assert.equal(text(sameCard, "output"), "hello");
  assert.match(text(sameCard, "note"), /already in English\. Name a language/);
});

test("a page restored from the back-forward cache asks again for a pending card", async () => {
  const env = createEnvironment();
  env.start();
  const card = env.add(PENDING);
  env.fire("pagehide", {});
  assert.equal(env.requests[0].options.signal.aborted, true);
  assert.equal(env.timeouts.size, 0);
  env.fire("pageshow", { persisted: false });
  assert.equal(env.requests.length, 1);
  env.fire("pageshow", { persisted: true });
  assert.equal(env.requests.length, 2);
  // The aborted request's late failure is ignored.
  env.requests[0].reject(new Error("aborted"));
  await flush();
  assert.equal(card.dataset.ptrState, "pending");
  await env.ok(env.requests[1]);
  assert.equal(text(card, "output"), "Hola");
  // A finished card is left alone.
  env.fire("pagehide", {});
  env.fire("pageshow", { persisted: true });
  assert.equal(env.requests.length, 2);
});

test("the script talks only to its own route and keeps search text out of URLs", () => {
  assert.doesNotMatch(SCRIPT, /https?:\/\//);
  assert.doesNotMatch(SCRIPT, /innerHTML|insertAdjacentHTML|document\.write|eval\(/);
  assert.equal((SCRIPT.match(/fetch\(/g) || []).length, 1);
  assert.match(SCRIPT, /method: "POST"/);
});
