(() => {
  "use strict";

  const CARD_SELECTOR = "[data-nav-card]";
  const ENGINES = { car: "fossgis_osrm_car", bike: "fossgis_osrm_bike", foot: "fossgis_osrm_foot" };
  const MAX_TILE_ERRORS = 6;
  // The tile route answers 503 while the server is at its limits, so a tile is tried again a few times,
  // waiting longer each time, before it counts as failed.
  const TILE_RETRIES = 3;
  const TILE_RETRY_MS = 2000;
  const maps = new WeakMap();
  let leafletPromise = null;
  let cssAdded = false;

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

  const point = (text) => {
    const [lat, lon] = String(text || "")
      .split(",")
      .map(Number);
    return Number.isFinite(lat) && Number.isFinite(lon) ? [lat, lon] : null;
  };

  const parseScope = (text) => {
    const parts = String(text || "")
      .split(",")
      .map(Number);
    if (parts.length !== 6 || !parts.every(Number.isInteger)) return null;
    const [zMin, zMax, x0, x1, y0, y1] = parts;
    return {
      zMin,
      zMax,
      south: tileToLat(y1 + 1, zMin),
      north: tileToLat(y0, zMin),
      west: tileToLon(x0, zMin),
      east: tileToLon(x1 + 1, zMin),
    };
  };

  // Map tiles are light in both themes, so the route keeps one colour, with a white casing for contrast.
  const ROUTE_COLOR = "#1a73e8";
  const END_COLOR = "#d93025";
  // An estimated flight is drawn dashed, so it doesn't pass for a road.
  const dashFor = (mode) => (mode === "plane" ? "10 9" : null);
  // A path previewed while hovering another mode.
  const PREVIEW_COLOR = "#9334e6";

  const reducedMotion = () => {
    try {
      return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
    } catch {
      return false;
    }
  };

  const loadLeaflet = (card) => {
    if (window.L && typeof window.L.map === "function") return Promise.resolve(window.L);
    const css = card.dataset.navLeafletCss;
    const js = card.dataset.navLeafletJs;
    if (!js) return Promise.reject(new Error("no library"));
    // The stylesheet is not awaited: some browsers never fire load for a cached sheet.
    if (css && !cssAdded) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = css;
      link.setAttribute("data-nav-leaflet", "");
      document.head.appendChild(link);
      cssAdded = true;
    }
    if (!leafletPromise) {
      leafletPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = js;
        script.async = true;
        script.setAttribute("data-nav-leaflet", "");
        script.onload = () => (window.L && typeof window.L.map === "function" ? resolve(window.L) : reject(new Error("no L")));
        script.onerror = () => reject(new Error("load failed"));
        document.head.appendChild(script);
      }).catch((error) => {
        leafletPromise = null;
        throw error;
      });
    }
    return leafletPromise;
  };

  const pointsFor = (card, mode) => {
    const from = point(card.dataset.navFromLl);
    const to = point(card.dataset.navToLl);
    const key = `navGeom${mode.charAt(0).toUpperCase()}${mode.slice(1)}`;
    const decoded = decodePolyline(card.dataset[key]);
    if (decoded.length >= 2) return decoded;
    return from && to ? [from, to] : [];
  };

  const stopTimers = (state) => {
    state?.timers?.forEach((timer) => clearTimeout(timer));
    state?.timers?.clear();
  };

  const fail = (card, el) => {
    const state = maps.get(card);
    stopTimers(state);
    if (state?.map) {
      try {
        state.map.remove();
      } catch {
        // The map is gone either way.
      }
    }
    maps.set(card, { failed: true });
    el.hidden = true;
  };

  const fit = (state) => {
    if (!state.map || !state.line) return;
    try {
      state.map.fitBounds(state.line.getBounds(), { padding: [16, 16], animate: false });
    } catch {
      // A route without points has no bounds.
    }
  };

  const draw = (card, el, L) => {
    if (!el.isConnected && el.isConnected !== undefined) return;
    const scope = parseScope(card.dataset.navScope);
    const from = point(card.dataset.navFromLl);
    const to = point(card.dataset.navToLl);
    const tiles = card.dataset.navTiles;
    if (!scope || !from || !to || !tiles) {
      fail(card, el);
      return;
    }
    const status = el.querySelector("[data-nav-map-status]");
    if (status) status.remove();
    const bounds = L.latLngBounds([scope.south, scope.west], [scope.north, scope.east]);
    const still = reducedMotion();
    const touch = "ontouchstart" in window;
    const map = L.map(el, {
      zoomControl: true,
      attributionControl: false,
      scrollWheelZoom: false,
      dragging: !touch,
      minZoom: scope.zMin,
      maxZoom: scope.zMax,
      maxBounds: bounds,
      maxBoundsViscosity: 1,
      zoomAnimation: !still,
      fadeAnimation: !still,
      markerZoomAnimation: !still,
    });
    const state = { map, L, line: null, preview: null, errors: 0, timers: new Set() };
    maps.set(card, state);
    // Leaflet wraps each tile's bounds into -180..180 before comparing them with these, so an area past the
    // date line (a flight across the Pacific) would get no tiles. The tile route still checks the area.
    const wraps = scope.west < -180 || scope.east > 180;
    const layer = L.tileLayer(tiles, { bounds: wraps ? undefined : bounds, minZoom: scope.zMin, maxZoom: scope.zMax, keepBuffer: 2 });
    layer.on("tileload", () => {
      state.errors = 0;
    });
    layer.on("tileerror", (event) => {
      const tile = event?.tile;
      const tries = Number(tile?.dataset?.navTries || 0);
      if (tile && tries < TILE_RETRIES && typeof tile.src === "string" && tile.src) {
        tile.dataset.navTries = String(tries + 1);
        const timer = setTimeout(() => {
          state.timers.delete(timer);
          if (maps.get(card) !== state || tile.isConnected === false) return;
          // Leaflet keeps its load and error handlers on the image, so the retry reports back to it.
          tile.src = `${tile.src.replace(/&try=\d+$/, "")}&try=${tries + 1}`;
        }, TILE_RETRY_MS * 2 ** tries);
        state.timers.add(timer);
        return;
      }
      state.errors += 1;
      // Tokens die with a server restart, so a run of failed tiles means the map can't load any more.
      if (state.errors >= MAX_TILE_ERRORS) fail(card, el);
    });
    layer.addTo(map);
    const points = pointsFor(card, card.dataset.navMode || "car");
    state.casing = L.polyline(points, { color: "#ffffff", weight: 8, opacity: 0.9, interactive: false }).addTo(map);
    state.line = L.polyline(points, { color: ROUTE_COLOR, weight: 5, opacity: 1, interactive: false, dashArray: dashFor(card.dataset.navMode) }).addTo(map);
    L.circleMarker(from, { radius: 6, color: "#ffffff", weight: 2, fillColor: ROUTE_COLOR, fillOpacity: 1, interactive: false }).addTo(map);
    L.circleMarker(to, { radius: 7, color: "#ffffff", weight: 2, fillColor: END_COLOR, fillOpacity: 1, interactive: false }).addTo(map);
    fit(state);
    // A card mounted while hidden has no size yet; Leaflet needs one to fit the route.
    if (el.clientWidth === 0 && el.clientHeight === 0 && typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(() => {
        if (el.clientWidth === 0) return;
        observer.disconnect();
        map.invalidateSize();
        fit(state);
      });
      observer.observe(el);
    }
  };

  const clearPreview = (state) => {
    if (!state?.preview) return;
    state.preview.remove();
    state.preview = null;
  };

  /**
   * Hovering or focusing another mode draws its path in purple under the selected route, which stays
   * blue on top, so both can be compared. The map doesn't move.
   */
  const preview = (card, mode) => {
    const state = maps.get(card);
    if (!state?.map) return;
    clearPreview(state);
    if (mode === (card.dataset.navMode || "car")) return;
    const points = pointsFor(card, mode);
    if (points.length < 2) return;
    state.preview = state.L.polyline(points, { color: PREVIEW_COLOR, weight: 4, opacity: 0.9, interactive: false, dashArray: dashFor(mode) }).addTo(state.map);
    state.preview.bringToBack?.();
  };

  const select = (card, mode) => {
    clearPreview(maps.get(card));
    card.dataset.navMode = mode;
    card.querySelectorAll("[data-nav-mode-btn]").forEach((button) => {
      button.setAttribute("aria-pressed", button.getAttribute("data-nav-mode-btn") === mode ? "true" : "false");
    });
    const open = card.querySelector("[data-nav-open]");
    if (open && ENGINES[mode]) {
      try {
        const url = new URL(open.getAttribute("href"));
        url.searchParams.set("engine", ENGINES[mode]);
        open.setAttribute("href", url.toString());
      } catch {
        // Leave the link as it is.
      }
    }
    const state = maps.get(card);
    if (state?.line) {
      const points = pointsFor(card, mode);
      state.casing?.setLatLngs(points);
      state.line.setLatLngs(points);
      state.line.setStyle?.({ dashArray: dashFor(mode) });
      fit(state);
    }
  };

  // A skeleton whose search turns out not to be a trip leaves no empty panel behind.
  const hidePanel = (card) => {
    const panel = card.closest?.(".results-slot-panel, .results-slot-panel-full-width") || card;
    panel.hidden = true;
  };

  /** Shows one of the card's location messages; every state but "finding" offers to try again. */
  const locateState = (card, state) => {
    card.dataset.navLocateState = state;
    const status = card.querySelector("[data-nav-locate-status]");
    if (status) status.textContent = card.getAttribute(`data-nav-msg-${state}`) || "";
    const retry = card.querySelector("[data-nav-locate-retry]");
    if (retry) retry.hidden = state === "finding" || state === "insecure";
  };

  /**
   * "Distance to chicago": asks the browser for the visitor's position, rounded to about 100 m, and loads
   * the trip from there. Browsers share it only with secure (https) pages and only with permission.
   */
  const locate = (card) => {
    const geo = typeof navigator !== "undefined" ? navigator.geolocation : null;
    if (window.isSecureContext === false) {
      locateState(card, "insecure");
      return;
    }
    if (!geo || typeof geo.getCurrentPosition !== "function") {
      locateState(card, "unavailable");
      return;
    }
    locateState(card, "finding");
    geo.getCurrentPosition(
      (position) => {
        const lat = Number(position?.coords?.latitude);
        const lon = Number(position?.coords?.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
          locateState(card, "unavailable");
          return;
        }
        const src = `${card.dataset.navLocate}&from=${lat.toFixed(3)},${lon.toFixed(3)}`;
        fill(card, src, () => locateState(card, "failed"));
      },
      (error) => locateState(card, error?.code === 1 ? "denied" : "unavailable"),
      { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 },
    );
  };

  /** Swaps a skeleton for the finished card from the plugin route. */
  const fill = (card, src = card.dataset.navSrc, onEmpty = () => hidePanel(card)) => {
    fetch(src, { credentials: "same-origin" })
      .then((response) => (response.status === 200 ? response.text() : ""))
      .then((html) => {
        if (!card.isConnected) return;
        // The card comes from this plugin's own route on the same origin, which escapes everything it
        // interpolates, the same HTML degoog would have inserted for the slot.
        const holder = document.createElement("div");
        holder.innerHTML = html;
        const next = holder.firstElementChild;
        if (!next || !next.matches(CARD_SELECTOR)) {
          onEmpty();
          return;
        }
        card.replaceWith(next);
        mount(next);
      })
      .catch(() => {
        if (card.isConnected) onEmpty();
      });
  };

  const mount = (card) => {
    if (card.dataset.navMounted === "1") return;
    card.dataset.navMounted = "1";
    if (card.dataset.navLocate) {
      card.querySelector("[data-nav-locate-retry]")?.addEventListener("click", () => locate(card));
      locate(card);
      return;
    }
    if (card.dataset.navSrc) {
      fill(card);
      return;
    }
    card.querySelectorAll("[data-nav-mode-btn]").forEach((button) => {
      button.addEventListener("click", () => {
        if (button.disabled) return;
        select(card, button.getAttribute("data-nav-mode-btn"));
      });
      const show = () => {
        if (!button.disabled) preview(card, button.getAttribute("data-nav-mode-btn"));
      };
      const hide = () => clearPreview(maps.get(card));
      button.addEventListener("mouseenter", show);
      button.addEventListener("focus", show);
      button.addEventListener("mouseleave", hide);
      button.addEventListener("blur", hide);
    });
    const el = card.querySelector("[data-nav-map]");
    if (!el) return;
    loadLeaflet(card)
      .then((L) => draw(card, el, L))
      .catch(() => fail(card, el));
  };

  const release = (node) => {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return;
    const cards = node.matches?.(CARD_SELECTOR) ? [node] : [];
    node.querySelectorAll?.(CARD_SELECTOR).forEach((card) => cards.push(card));
    for (const card of cards) {
      const state = maps.get(card);
      stopTimers(state);
      if (!state?.map) continue;
      try {
        state.map.remove();
      } catch {
        // Already removed.
      }
      maps.delete(card);
    }
  };

  const scanTree = (root) => {
    if (!root || (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE)) return;
    if (root.matches?.(CARD_SELECTOR)) mount(root);
    root.querySelectorAll?.(CARD_SELECTOR).forEach(mount);
  };

  const init = () => {
    scanTree(document);
    const observer = new MutationObserver((records) => {
      records.forEach((record) => {
        (record.removedNodes || []).forEach(release);
        (record.addedNodes || []).forEach(scanTree);
      });
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) scanTree(document);
    });
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
