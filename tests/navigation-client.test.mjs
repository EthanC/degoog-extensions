import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

const pluginDir = path.resolve("plugins/navigation");
const fixtureDir = path.resolve("tests/fixtures/navigation");
const SCRIPT = await readFile(path.join(pluginDir, "script.js"), "utf8");
const template = await readFile(path.join(pluginDir, "template.html"), "utf8");
const en = JSON.parse(await readFile(path.join(pluginDir, "locales", "en.json"), "utf8"));
const fixtures = Object.assign(
  {},
  ...(await Promise.all(["photon", "osrm"].map(async (name) => JSON.parse(await readFile(path.join(fixtureDir, `${name}.json`), "utf8"))))),
);

// Routes were recorded before the plugin asked OSRM for steps; the answers are the same otherwise.
for (const [url, entry] of Object.entries(fixtures)) {
  if (url.includes("steps=false")) fixtures[url.replace("steps=false", "steps=true")] = entry;
}

const lookup = (bank, key) =>
  key.split(".").reduce((cur, part) => (cur && typeof cur === "object" ? cur[part] : undefined), bank);
const translate = (key, vars) => {
  const value = lookup(en, key);
  if (typeof value !== "string") return key;
  return vars ? value.replace(/\{([^}]+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match)) : value;
};

const API_BASE = "/api/plugin/someone-degoog-extensions-navigation";
const { slot, _internals } = await import(pathToFileURL(path.join(pluginDir, "index.js")).href);
slot.t = translate;
let rewrite = (url) => url;
slot.init({
  template,
  apiBase: API_BASE,
  fetch: async (url) => {
    const entry = fixtures[rewrite(url).replace("steps=true", "steps=false")];
    return entry
      ? new Response(JSON.stringify(entry.body), { status: entry.status, headers: { "content-type": "application/json" } })
      : new Response("{}", { status: 404 });
  },
});
const defaults = Object.fromEntries(slot.settingsSchema.map((field) => [field.key, field.default]));
_internals.setClock({ now: () => Date.now(), sleep: async () => {} });

const render = async (query, { patch, nojs = false } = {}) => {
  _internals.clearCaches();
  _internals.setPeek(60_000);
  slot.configure(defaults);
  rewrite = patch ?? ((url) => url);
  const { html } = await slot.execute(query, { locale: "en-US", nojs });
  assert.ok(html, query);
  return html;
};

const kebab = (key) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

const matchesSelector = (el, selector) => {
  if (selector.includes(",")) return selector.split(",").some((part) => matchesSelector(el, part.trim()));
  if (selector.startsWith(".")) return el.classList.contains(selector.slice(1));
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
    this.hidden = "hidden" in attrs;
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
    this.classList = { contains: (name) => classes().has(name) };
  }

  get disabled() {
    return this.attributes.has("disabled");
  }

  set innerHTML(html) {
    this.children = [];
    this.ownText = "";
    const parsed = parseCard(`<div>${html}</div>`);
    for (const child of parsed?.children ?? []) this.appendChild(child);
  }

  get firstElementChild() {
    return this.children[0] ?? null;
  }

  replaceWith(next) {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    next.parentElement = parent;
    parent.children.splice(index, 1, next);
    this.parentElement = null;
  }

  closest(selector) {
    let node = this;
    while (node && !node.isRoot) {
      if (node.matches(selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  get textContent() {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value) {
    this.children = [];
    this.ownText = String(value);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    this.onAppend?.(child);
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }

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

  click() {
    this.fire("click");
  }

  fire(type) {
    for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault() {} });
  }
}

const decode = (text) =>
  text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#123;/g, "{").replace(/&amp;/g, "&");

// Enough HTML parsing for the plugin's own well-formed markup.
const parseCard = (html) => {
  const holder = new FakeElement("div");
  const stack = [holder];
  for (const match of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*)>|([^<]+)/gi)) {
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

// A stand-in for Leaflet that records what the script asks of it.
const fakeLeaflet = () => {
  const log = { maps: [], tiles: [], lines: [], markers: [] };
  const addable = (obj) => {
    obj.addTo = (map) => {
      map.layers.push(obj);
      return obj;
    };
    return obj;
  };
  const L = {
    log,
    latLngBounds: (sw, ne) => ({ sw, ne }),
    map: (el, options) => {
      const map = {
        el,
        options,
        layers: [],
        fits: [],
        removed: false,
        fitBounds(bounds, opts) {
          map.fits.push({ bounds, opts });
          return map;
        },
        remove() {
          map.removed = true;
        },
        invalidateSize() {},
      };
      log.maps.push(map);
      return map;
    },
    tileLayer: (url, options) => {
      const handlers = {};
      const layer = addable({
        url,
        options,
        handlers,
        on(type, fn) {
          handlers[type] = fn;
          return layer;
        },
      });
      log.tiles.push(layer);
      return layer;
    },
    polyline: (points, options) => {
      const line = addable({
        points,
        options,
        removed: false,
        backed: false,
        remove() {
          line.removed = true;
        },
        bringToBack() {
          line.backed = true;
          return line;
        },
        setLatLngs(next) {
          line.points = next;
          return line;
        },
        getBounds: () => ({ points: line.points }),
      });
      log.lines.push(line);
      return line;
    },
    circleMarker: (point, options) => {
      const marker = addable({ point, options });
      log.markers.push(marker);
      return marker;
    },
  };
  return L;
};

const createEnvironment = ({ secure = true, geolocation = null } = {}) => {
  const root = new FakeElement("html");
  root.isRoot = true;
  const head = new FakeElement("head");
  const body = new FakeElement("body");
  root.appendChild(head);
  root.appendChild(body);
  const scripts = [];
  const links = [];
  head.onAppend = (child) => {
    if (child.tagName === "SCRIPT") scripts.push(child);
    if (child.tagName === "LINK") links.push(child);
  };
  const windowListeners = new Map();
  const observers = [];
  const requests = [];
  // Fake timers: nothing runs until the test calls runTimers().
  const timers = new Map();
  let timerId = 0;

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.active = false;
      observers.push(this);
    }

    observe() {
      this.active = true;
    }

    disconnect() {
      this.active = false;
    }
  }

  const window = {
    isSecureContext: secure,
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
  };
  const document = {
    nodeType: 9,
    readyState: "complete",
    documentElement: root,
    head,
    body,
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    createElement: (tag) => new FakeElement(tag),
    addEventListener() {},
  };
  const context = vm.createContext({
    window,
    document,
    URL,
    fetch: (url, init) => new Promise((resolve, reject) => requests.push({ url, init, resolve, reject })),
    navigator: geolocation ? { geolocation } : {},
    Node: { ELEMENT_NODE: 1, DOCUMENT_NODE: 9 },
    MutationObserver: FakeMutationObserver,
    setTimeout: (fn, ms) => {
      timerId += 1;
      timers.set(timerId, { fn, ms });
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    t: translate,
  });
  const notify = (record) => observers.filter((o) => o.active).forEach((o) => o.callback([record]));
  return {
    root,
    body,
    scripts,
    links,
    window,
    requests,
    timers,
    runTimers: () => {
      const due = [...timers.entries()];
      timers.clear();
      for (const [, timer] of due) timer.fn();
    },
    // Answers the n-th fetch the script made.
    respond: (index, status, html) => requests[index].resolve({ status, text: async () => html }),
    load: () => vm.runInContext(SCRIPT, context),
    addNode: (node) => {
      body.appendChild(node);
      notify({ addedNodes: [node] });
    },
    removeNode: (node) => {
      node.remove();
      notify({ removedNodes: [node] });
    },
    fireWindow: (type, event = {}) => (windowListeners.get(type) ?? []).forEach((fn) => fn(event)),
    // Finishes loading the library the script asked for.
    loadLibrary: (index = 0) => {
      const L = fakeLeaflet();
      window.L = L;
      scripts[index].onload();
      return L;
    },
    failLibrary: (index = 0) => scripts[index].onerror(),
  };
};

// Arrays made inside the vm context have their own prototypes.
const plain = (value) => JSON.parse(JSON.stringify(value));

const flush = async () => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const mounted = async (query, options) => {
  const html = await render(query, options);
  const env = createEnvironment();
  env.load();
  const card = parseCard(html);
  env.addNode(card);
  return { env, card, html };
};

test("a card loads Leaflet once and draws the selected route inside the token's area", async () => {
  const { env, card } = await mounted("new york to philadelphia");
  assert.equal(card.dataset.navMounted, "1");
  assert.equal(env.scripts.length, 1);
  assert.equal(env.links.length, 1);
  assert.equal(env.scripts[0].src, `${API_BASE}/leaflet.js?v=1.9.4`);
  assert.equal(env.links[0].href, `${API_BASE}/leaflet.css?v=1.9.4`);
  assert.equal(env.links[0].rel, "stylesheet");
  const L = env.loadLibrary();
  await flush();
  assert.equal(L.log.maps.length, 1);
  const map = L.log.maps[0];
  const el = card.querySelector("[data-nav-map]");
  assert.equal(map.el, el);
  assert.equal(el.querySelector("[data-nav-map-status]"), null);
  const [zMin, zMax, x0, x1, y0, y1] = card.dataset.navScope.split(",").map(Number);
  assert.equal(map.options.minZoom, zMin);
  assert.equal(map.options.maxZoom, zMax);
  assert.equal(map.options.attributionControl, false);
  assert.equal(map.options.scrollWheelZoom, false);
  const tiles = L.log.tiles[0];
  assert.equal(tiles.url, card.dataset.navTiles);
  assert.equal(tiles.options.minZoom, zMin);
  assert.equal(tiles.options.maxZoom, zMax);
  assert.deepEqual(plain(tiles.options.bounds), {
    sw: [_internals.tileToLat(y1 + 1, zMin), _internals.tileToLon(x0, zMin)],
    ne: [_internals.tileToLat(y0, zMin), _internals.tileToLon(x1 + 1, zMin)],
  });
  assert.equal(map.options.maxBounds, tiles.options.bounds);
  const route = _internals.decodePolyline(card.dataset.navGeomCar);
  assert.ok(route.length > 2);
  assert.deepEqual(plain(L.log.lines[0].points), route);
  assert.equal(L.log.markers.length, 2);
  assert.deepEqual(plain(L.log.markers[0].point), card.dataset.navFromLl.split(",").map(Number));
  assert.equal(map.fits.length, 1);
  // Every point of the route lies inside the tile area the token allows.
  const { sw, ne } = tiles.options.bounds;
  for (const [lat, lon] of route) assert.ok(lat > sw[0] && lat < ne[0] && lon > sw[1] && lon < ne[1]);
});

test("two cards share one library load", async () => {
  const html = await render("new york to philadelphia");
  const env = createEnvironment();
  env.load();
  env.addNode(parseCard(html));
  env.addNode(parseCard(html));
  assert.equal(env.scripts.length, 1);
  assert.equal(env.links.length, 1);
  const L = env.loadLibrary();
  await flush();
  assert.equal(L.log.maps.length, 2);
});

test("mode buttons swap the route and the OpenStreetMap link", async () => {
  const { env, card } = await mounted("new york to philadelphia");
  const L = env.loadLibrary();
  await flush();
  const button = (mode) => card.querySelector(`[data-nav-mode-btn="${mode}"]`);
  const open = card.querySelector("[data-nav-open]");
  const route = new URL(open.getAttribute("href")).searchParams.get("route");
  assert.equal(new URL(open.getAttribute("href")).searchParams.get("engine"), "fossgis_osrm_car");
  button("bike").click();
  assert.equal(card.dataset.navMode, "bike");
  assert.equal(button("bike").getAttribute("aria-pressed"), "true");
  assert.equal(button("car").getAttribute("aria-pressed"), "false");
  assert.deepEqual(plain(L.log.lines[0].points), _internals.decodePolyline(card.dataset.navGeomBike));
  assert.equal(new URL(open.getAttribute("href")).searchParams.get("engine"), "fossgis_osrm_bike");
  assert.equal(L.log.maps[0].fits.length, 2);
  button("foot").click();
  assert.deepEqual(plain(L.log.lines[0].points), _internals.decodePolyline(card.dataset.navGeomFoot));
  assert.equal(new URL(open.getAttribute("href")).searchParams.get("engine"), "fossgis_osrm_foot");
  assert.equal(new URL(open.getAttribute("href")).searchParams.get("route"), route);
});

test("a mode without a route can't be selected", async () => {
  const { env, card } = await mounted("new york to philadelphia", {
    patch: (url) => (url.includes("routed-foot") ? "missing" : url),
  });
  const L = env.loadLibrary();
  await flush();
  const foot = card.querySelector('[data-nav-mode-btn="foot"]');
  assert.equal(foot.disabled, true);
  foot.click();
  assert.equal(card.dataset.navMode, "car");
  assert.deepEqual(plain(L.log.lines[0].points), _internals.decodePolyline(card.dataset.navGeomCar));
});

test("an estimated flight is drawn as a dashed arc", async () => {
  const { env, card } = await mounted("honolulu to los angeles");
  assert.equal(card.dataset.navMode, "plane");
  const L = env.loadLibrary();
  await flush();
  const line = L.log.lines.find((l) => l.options.color !== "#ffffff");
  assert.equal(line.options.dashArray, "10 9");
  assert.deepEqual(plain(line.points), _internals.decodePolyline(card.dataset.navGeomPlane));
  const road = await mounted("new york to philadelphia");
  const L2 = road.env.loadLibrary();
  await flush();
  assert.equal(L2.log.lines.find((l) => l.options.color !== "#ffffff").options.dashArray, null);
});

test("tiles past the date line are not filtered out by Leaflet", async () => {
  const html = await render("new york to philadelphia");
  const card = parseCard(html.replace(/data-nav-scope="[^"]*"/, 'data-nav-scope="1,5,1,2,0,1"'));
  const env = createEnvironment();
  env.load();
  env.addNode(card);
  const L = env.loadLibrary();
  await flush();
  assert.equal(L.log.tiles[0].options.bounds, undefined);
  assert.deepEqual(plain(L.log.maps[0].options.maxBounds), { sw: [-85.0511287798066, 0], ne: [85.0511287798066, 360] });
});

test("a route without usable geometry is drawn as a straight line", async () => {
  const html = await render("new york to philadelphia");
  const card = parseCard(html.replace(/data-nav-geom-car="[^"]*"/, 'data-nav-geom-car=""'));
  const env = createEnvironment();
  env.load();
  env.addNode(card);
  const L = env.loadLibrary();
  await flush();
  assert.deepEqual(plain(L.log.lines[0].points), [card.dataset.navFromLl.split(",").map(Number), card.dataset.navToLl.split(",").map(Number)]);
});

test("a run of tile errors hides the map, but a tile that loads resets the count", async () => {
  const { env, card } = await mounted("new york to philadelphia");
  const L = env.loadLibrary();
  await flush();
  const el = card.querySelector("[data-nav-map]");
  const { handlers } = L.log.tiles[0];
  for (let i = 0; i < 5; i += 1) handlers.tileerror();
  handlers.tileload();
  for (let i = 0; i < 5; i += 1) handlers.tileerror();
  assert.equal(el.hidden, false);
  handlers.tileerror();
  assert.equal(el.hidden, true);
  assert.equal(L.log.maps[0].removed, true);
  assert.ok(card.querySelector("[data-nav-open]"));
});

test("a tile that fails is tried again a few times before it counts, so a busy server doesn't hide the map", async () => {
  const { env, card } = await mounted("new york to philadelphia");
  const L = env.loadLibrary();
  await flush();
  const el = card.querySelector("[data-nav-map]");
  const { handlers } = L.log.tiles[0];
  // The tile route answers 503 while it is busy; Leaflet only reports an error.
  const tiles = Array.from({ length: 8 }, (_, i) => {
    const tile = new FakeElement("img");
    tile.src = `${API_BASE}/tile?z=5&x=${i}&y=3&k=token`;
    el.appendChild(tile);
    return tile;
  });
  for (let round = 1; round <= 3; round += 1) {
    for (const tile of tiles) handlers.tileerror({ tile });
    assert.equal(el.hidden, false, `round ${round}`);
    assert.equal(env.timers.size, 8);
    // Each retry waits longer: 2, 4, then 8 seconds.
    assert.ok([...env.timers.values()].every((timer) => timer.ms === 1000 * 2 ** round));
    env.runTimers();
    assert.ok(tiles.every((tile) => tile.src.endsWith(`&k=token&try=${round}`)), `round ${round}`);
  }
  // A tile that loads after a retry resets the count.
  handlers.tileload();
  for (const tile of tiles.slice(0, 5)) handlers.tileerror({ tile });
  assert.equal(el.hidden, false);
  assert.equal(env.timers.size, 0, "no more retries");
  handlers.tileerror({ tile: tiles[5] });
  assert.equal(el.hidden, true);
  assert.equal(L.log.maps[0].removed, true);
});

test("pending tile retries stop when the card is removed", async () => {
  const { env, card } = await mounted("new york to philadelphia");
  const L = env.loadLibrary();
  await flush();
  const el = card.querySelector("[data-nav-map]");
  const tile = new FakeElement("img");
  tile.src = `${API_BASE}/tile?z=5&x=1&y=3&k=token`;
  el.appendChild(tile);
  L.log.tiles[0].handlers.tileerror({ tile });
  assert.equal(env.timers.size, 1);
  env.removeNode(card);
  assert.equal(env.timers.size, 0);
});

test("a library that fails to load hides the map and is tried again for the next card", async () => {
  const html = await render("new york to philadelphia");
  const env = createEnvironment();
  env.load();
  const first = parseCard(html);
  env.addNode(first);
  env.failLibrary(0);
  await flush();
  assert.equal(first.querySelector("[data-nav-map]").hidden, true);
  const second = parseCard(html);
  env.addNode(second);
  assert.equal(env.scripts.length, 2);
  assert.equal(env.links.length, 1);
  const L = env.loadLibrary(1);
  await flush();
  assert.equal(L.log.maps.length, 1);
  assert.equal(second.querySelector("[data-nav-map]").hidden, false);
});

test("removed cards release their map, and the second glance render mounts its own", async () => {
  const html = await render("new york to philadelphia");
  const env = createEnvironment();
  env.load();
  const first = parseCard(html);
  env.addNode(first);
  const L = env.loadLibrary();
  await flush();
  env.removeNode(first);
  assert.equal(L.log.maps[0].removed, true);
  const second = parseCard(html);
  env.addNode(second);
  await flush();
  assert.equal(second.dataset.navMounted, "1");
  assert.equal(L.log.maps.length, 2);
  assert.equal(L.log.maps[1].removed, false);
  // The library is already there, so nothing new is loaded.
  assert.equal(env.scripts.length, 1);
});

test("a card restored from the back-forward cache is mounted on pageshow", async () => {
  const html = await render("new york to philadelphia");
  const env = createEnvironment();
  env.load();
  const card = parseCard(html);
  env.body.appendChild(card);
  assert.equal(card.dataset.navMounted, undefined);
  env.fireWindow("pageshow", { persisted: false });
  assert.equal(card.dataset.navMounted, undefined);
  env.fireWindow("pageshow", { persisted: true });
  assert.equal(card.dataset.navMounted, "1");
});

test("cards without a map load nothing", async () => {
  const { env, card } = await mounted("new york to philadelphia", { nojs: true });
  assert.equal(card.dataset.navMounted, "1");
  assert.equal(env.scripts.length, 0);
  assert.equal(env.links.length, 0);
});

test("a skeleton is swapped for the finished card from the plugin route", async () => {
  const card = await render("new york to philadelphia");
  _internals.setPeek(0);
  _internals.clearCaches();
  const { html: skeletonHtml } = await slot.execute("new york to philadelphia", { locale: "en-US" });
  _internals.setPeek(60_000);
  assert.match(skeletonHtml, /nav-skeleton/);
  const env = createEnvironment();
  env.load();
  const panel = new FakeElement("div", { class: "results-slot-panel" });
  const skeleton = parseCard(skeletonHtml);
  panel.appendChild(skeleton);
  env.addNode(panel);
  assert.equal(env.requests.length, 1);
  assert.equal(env.requests[0].url, skeleton.dataset.navSrc);
  assert.ok(env.requests[0].url.startsWith(`${API_BASE}/panel?`));
  assert.equal(env.scripts.length, 0, "no map library for a skeleton");
  env.respond(0, 200, card);
  await flush();
  const filled = panel.querySelector("[data-nav-card]");
  assert.notEqual(filled, skeleton);
  assert.equal(filled.dataset.navMounted, "1");
  assert.ok(filled.querySelector('[data-nav-mode-btn="car"]'));
  assert.equal(env.scripts.length, 1, "the finished card loads the map");
  const L = env.loadLibrary();
  await flush();
  assert.equal(L.log.maps.length, 1);
});

test("a skeleton whose search has no panel hides the panel", async () => {
  _internals.setPeek(0);
  _internals.clearCaches();
  const { html } = await slot.execute("new york to philadelphia", { locale: "en-US" });
  _internals.setPeek(60_000);
  for (const [status, body] of [
    [204, ""],
    [503, "Unavailable"],
  ]) {
    const env = createEnvironment();
    env.load();
    const panel = new FakeElement("div", { class: "results-slot-panel" });
    panel.appendChild(parseCard(html));
    env.addNode(panel);
    env.respond(0, status, body);
    await flush();
    assert.equal(panel.hidden, true, String(status));
  }
  const env = createEnvironment();
  env.load();
  const panel = new FakeElement("div", { class: "results-slot-panel" });
  panel.appendChild(parseCard(html));
  env.addNode(panel);
  env.requests[0].reject(new Error("offline"));
  await flush();
  assert.equal(panel.hidden, true);
  // The full-width position has its own wrapper.
  const wide = createEnvironment();
  wide.load();
  const wrapper = new FakeElement("div", { class: "results-slot-panel-full-width" });
  wrapper.appendChild(parseCard(html));
  wide.addNode(wrapper);
  wide.respond(0, 204, "");
  await flush();
  assert.equal(wrapper.hidden, true);
});

test("the script stays small and only fetches its own route", () => {
  assert.ok(Buffer.byteLength(SCRIPT) < 16 * 1024);
  assert.doesNotMatch(SCRIPT, /XMLHttpRequest/);
  // One fetch, of a URL the server put on the card: data-nav-src, or data-nav-locate plus the position.
  assert.deepEqual([...SCRIPT.matchAll(/\bfetch\(([^,)]+)/g)].map((m) => m[1]), ["src"]);
  assert.match(SCRIPT, /const fill = \(card, src = card\.dataset\.navSrc,/);
  assert.match(SCRIPT, /const src = `\$\{card\.dataset\.navLocate\}&from=/);
});

// A stand-in for navigator.geolocation that answers when the test says so.
const fakeGeolocation = () => {
  const asks = [];
  return {
    asks,
    getCurrentPosition: (ok, fail, options) => asks.push({ ok, fail, options }),
    succeed: (i, lat, lon) => asks[i].ok({ coords: { latitude: lat, longitude: lon } }),
    deny: (i) => asks[i].fail({ code: 1 }),
    lose: (i) => asks[i].fail({ code: 2 }),
  };
};

const locateCard = async () => {
  _internals.clearCaches();
  _internals.setPeek(60_000);
  slot.configure(defaults);
  const { html } = await slot.execute("distance to new york", { locale: "en-US" });
  assert.match(html, /data-nav-locate=/);
  return html;
};

test("a destination-only card asks for the position and loads the trip from it", async () => {
  const html = await locateCard();
  const geo = fakeGeolocation();
  const env = createEnvironment({ geolocation: geo });
  env.load();
  const card = parseCard(html);
  env.addNode(card);
  assert.equal(geo.asks.length, 1);
  assert.equal(geo.asks[0].options.enableHighAccuracy, false);
  assert.equal(card.dataset.navLocateState, "finding");
  assert.equal(card.querySelector("[data-nav-locate-status]").textContent, "Finding your location…");
  geo.succeed(0, 39.952583, -75.165222);
  assert.equal(env.requests.length, 1);
  // The position is rounded to about 100 m before it leaves the browser.
  assert.ok(env.requests[0].url.endsWith("&from=39.953,-75.165"), env.requests[0].url);
  assert.ok(env.requests[0].url.startsWith(`${API_BASE}/panel?q=distance+to+new+york&l=en-US`));
  const full = await render("new york to philadelphia");
  env.respond(0, 200, full);
  await flush();
  assert.ok(env.body.querySelector('[data-nav-mode-btn="car"]'));
});

test("a refused or missing position explains itself and offers to try again", async () => {
  const html = await locateCard();
  const geo = fakeGeolocation();
  const env = createEnvironment({ geolocation: geo });
  env.load();
  const card = parseCard(html);
  env.addNode(card);
  geo.deny(0);
  const status = card.querySelector("[data-nav-locate-status]");
  const retry = card.querySelector("[data-nav-locate-retry]");
  assert.equal(card.dataset.navLocateState, "denied");
  assert.equal(status.textContent, "Allow location access for this site in your browser, then try again.");
  assert.equal(retry.hidden, false);
  retry.click();
  assert.equal(geo.asks.length, 2);
  assert.equal(card.dataset.navLocateState, "finding");
  assert.equal(retry.hidden, true);
  geo.lose(1);
  assert.equal(card.dataset.navLocateState, "unavailable");
  assert.match(status.textContent, /location services are on/);
  retry.click();
  geo.succeed(2, 40.7, -74);
  env.respond(0, 204, "");
  await flush();
  assert.equal(card.dataset.navLocateState, "failed");
  assert.equal(retry.hidden, false);
});

test("insecure pages and browsers without geolocation say why", async () => {
  const html = await locateCard();
  const insecure = createEnvironment({ secure: false, geolocation: fakeGeolocation() });
  insecure.load();
  const card = parseCard(html);
  insecure.addNode(card);
  assert.equal(card.dataset.navLocateState, "insecure");
  assert.equal(card.querySelector("[data-nav-locate-retry]").hidden, true);
  const none = createEnvironment();
  none.load();
  const other = parseCard(html);
  none.addNode(other);
  assert.equal(other.dataset.navLocateState, "unavailable");
});

test("hovering another mode previews its path under the selected one", async () => {
  const { env, card } = await mounted("new york to philadelphia");
  const L = env.loadLibrary();
  await flush();
  const button = (mode) => card.querySelector(`[data-nav-mode-btn="${mode}"]`);
  const selected = L.log.lines.find((l) => l.options.color === "#1a73e8");
  button("bike").fire("mouseenter");
  const preview = L.log.lines.at(-1);
  assert.notEqual(preview, selected);
  assert.equal(preview.options.color, "#9334e6");
  assert.equal(preview.backed, true, "drawn under the selected route");
  assert.deepEqual(plain(preview.points), _internals.decodePolyline(card.dataset.navGeomBike));
  assert.deepEqual(plain(selected.points), _internals.decodePolyline(card.dataset.navGeomCar), "the selected route stays");
  assert.equal(L.log.maps[0].fits.length, 1, "the map doesn't move");
  button("bike").fire("mouseleave");
  assert.equal(preview.removed, true);
  // Keyboard focus previews too, the plane dashed; hovering the selected mode shows nothing extra.
  button("plane").fire("focus");
  assert.equal(L.log.lines.at(-1).options.dashArray, "10 9");
  button("plane").fire("blur");
  const count = L.log.lines.length;
  button("car").fire("mouseenter");
  assert.equal(L.log.lines.length, count);
  // Choosing the previewed mode replaces the preview with the real route.
  button("foot").fire("mouseenter");
  const footPreview = L.log.lines.at(-1);
  button("foot").click();
  assert.equal(footPreview.removed, true);
  assert.deepEqual(plain(selected.points), _internals.decodePolyline(card.dataset.navGeomFoot));
});
