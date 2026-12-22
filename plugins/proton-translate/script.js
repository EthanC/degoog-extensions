(function () {
  "use strict";

  const CARD_SELECTOR = "[data-ptr-card]";
  const COPY_FEEDBACK_MS = 1200;
  // The server gives Proton up to 22 s, so the browser waits a little longer than that.
  const REQUEST_MS = 30000;
  // How long a card someone edited is remembered for the second render of the same search.
  const MEMORY_MS = 10 * 60 * 1000;

  const originalLabels = new WeakMap();
  const resetTimers = new WeakMap();
  // The request a card is waiting for. A newer one replaces it, and an answer to an old one is dropped.
  const requests = new WeakMap();
  let remembered = null;

  const part = (card, name) => card.querySelector(`[data-ptr-${name}]`);

  const message = (card, name, vars) => {
    let text = card.getAttribute(`data-ptr-msg-${name}`) || "";
    Object.keys(vars || {}).forEach((key) => {
      text = text.split(`{${key}}`).join(String(vars[key]));
    });
    return text;
  };

  const isForm = (card) => card.dataset.ptrMode === "form";

  const readText = (card) => {
    const input = part(card, "input");
    if (!input) return "";
    const raw = typeof input.value === "string" ? input.value : input.textContent || "";
    return raw.replace(/\r\n?/g, "\n").trim();
  };

  const sourceOf = (card) => {
    const select = part(card, "source");
    return select ? select.value || "" : card.dataset.ptrSource || "";
  };

  const targetOf = (card) => {
    const select = part(card, "target");
    return select ? select.value || "" : card.dataset.ptrTarget || "";
  };

  const setNote = (card, text, kind) => {
    const note = part(card, "note");
    if (!note) return;
    note.textContent = text || "";
    note.dataset.ptrKind = kind || "";
  };

  const setOutput = (card, text) => {
    const output = part(card, "output");
    if (output) output.textContent = text || "";
    const copy = part(card, "copy");
    if (copy) copy.hidden = !text;
  };

  const setState = (card, state) => {
    card.dataset.ptrState = state;
    const output = part(card, "output");
    if (!output) return;
    if (state === "pending") output.setAttribute("aria-busy", "true");
    else output.removeAttribute("aria-busy");
  };

  const snapshot = (card) => {
    const note = part(card, "note");
    const output = part(card, "output");
    return {
      text: readText(card),
      source: sourceOf(card),
      target: targetOf(card),
      detected: card.dataset.ptrDetected || "",
      auto: card.dataset.ptrAuto || "",
      state: card.dataset.ptrState || "",
      output: output ? output.textContent || "" : "",
      note: note ? note.textContent || "" : "",
      kind: note ? note.dataset.ptrKind || "" : "",
    };
  };

  /** Keeps what a visitor did to a card, in case degoog renders the search's panel again. */
  const remember = (card) => {
    if (!isForm(card) || card.dataset.ptrTouched !== "1") return;
    remembered = { key: card.dataset.ptrKey || "", card, at: Date.now(), ...snapshot(card) };
  };

  const touch = (card) => {
    card.dataset.ptrTouched = "1";
    remember(card);
  };

  const done = (card, data) => {
    const form = isForm(card);
    const same = data.same === true;
    card.dataset.ptrDetected = typeof data.source === "string" ? data.source : "";
    const output = part(card, "output");
    if (output) output.setAttribute("lang", targetOf(card));
    setState(card, same ? "same" : "done");
    // A text that is already in the visitor's language has nothing to show in the form.
    setOutput(card, same && form ? "" : data.text);
    const sourceLabel = part(card, "source-label");
    if (sourceLabel && data.sourceName) sourceLabel.textContent = data.sourceName;
    if (same) setNote(card, message(card, form ? "same" : "samestatic", { language: data.targetName || "" }), "");
    else if (form && !sourceOf(card) && data.sourceName) setNote(card, message(card, "detected", { language: data.sourceName }), "");
    else setNote(card, "", "");
    remember(card);
  };

  const fail = (card, reason, text) => {
    setState(card, "error");
    setOutput(card, "");
    setNote(card, text || message(card, reason) || message(card, "unavailable"), "error");
    remember(card);
  };

  const reasonOf = (status, data) => {
    const reason = data && typeof data.reason === "string" ? data.reason.toLowerCase() : "";
    if (["busy", "limit", "toolong", "expired"].indexOf(reason) >= 0) return reason;
    if (status === 429) return "busy";
    return "unavailable";
  };

  const cancel = (card) => {
    const request = requests.get(card);
    if (!request) return;
    requests.delete(card);
    window.clearTimeout(request.timer);
    try {
      request.controller?.abort();
    } catch {
      // Nothing to stop.
    }
  };

  /** Sends the card's text to the plugin's route and shows the answer. */
  const run = (card) => {
    const url = card.dataset.ptrUrl;
    const token = card.dataset.ptrToken;
    if (!url || !token) return;
    const text = readText(card);
    const target = targetOf(card);
    cancel(card);
    if (!text || !target) {
      setState(card, "empty");
      setOutput(card, "");
      setNote(card, "", "");
      remember(card);
      return;
    }
    const max = Number(card.dataset.ptrMax) || 0;
    if (max && text.length > max) {
      fail(card, "toolong");
      return;
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const request = { controller, timer: 0 };
    request.timer = window.setTimeout(() => {
      if (requests.get(card) !== request) return;
      cancel(card);
      fail(card, "unavailable");
    }, REQUEST_MS);
    requests.set(card, request);
    setState(card, "pending");
    setOutput(card, "");
    setNote(card, message(card, "loading"), "");
    remember(card);
    const current = () => requests.get(card) === request;
    const settle = () => {
      requests.delete(card);
      window.clearTimeout(request.timer);
    };
    fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        token,
        text,
        source: sourceOf(card),
        target,
        locale: card.dataset.ptrLocale || "",
        auto: card.dataset.ptrAuto === "1",
      }),
      signal: controller ? controller.signal : undefined,
    })
      .then((response) =>
        response
          .json()
          .catch(() => null)
          .then((data) => ({ status: response.status, data })),
      )
      .then(({ status, data }) => {
        if (!current()) return;
        settle();
        if (data && data.ok === true && typeof data.text === "string") done(card, data);
        else fail(card, reasonOf(status, data), data && typeof data.message === "string" ? data.message : "");
      })
      .catch(() => {
        if (!current()) return;
        settle();
        fail(card, "unavailable");
      });
  };

  const copyText = async (card, button) => {
    const output = part(card, "output");
    const value = output ? output.textContent || "" : "";
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Plain-HTTP pages have no clipboard API.
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
      } finally {
        area.remove();
      }
    }
    if (!originalLabels.has(button)) originalLabels.set(button, button.getAttribute("aria-label") || "");
    const original = originalLabels.get(button);
    const copied = message(card, "copied") || original;
    button.classList.add("ptr-copy--done");
    button.setAttribute("aria-label", copied);
    button.setAttribute("title", copied);
    window.clearTimeout(resetTimers.get(button));
    resetTimers.set(
      button,
      window.setTimeout(() => {
        resetTimers.delete(button);
        button.classList.remove("ptr-copy--done");
        button.setAttribute("aria-label", original);
        button.setAttribute("title", original);
      }, COPY_FEEDBACK_MS),
    );
  };

  /** Turns the translation into the text, and the languages around. */
  const swap = (card) => {
    const source = part(card, "source");
    const target = part(card, "target");
    const input = part(card, "input");
    if (!source || !target || !input) return;
    const from = source.value || card.dataset.ptrDetected || "";
    const to = target.value || "";
    if (!from || !to || from === to) return;
    const output = part(card, "output");
    const translated = output ? (output.textContent || "").trim() : "";
    source.value = to;
    target.value = from;
    card.dataset.ptrAuto = "";
    card.dataset.ptrDetected = "";
    if (translated) input.value = translated;
    touch(card);
    run(card);
  };

  /** Puts back what a visitor had done to the card this one replaces. */
  const restore = (card) => {
    const saved = remembered;
    if (!saved || !isForm(card)) return false;
    if (saved.card === card || saved.key !== (card.dataset.ptrKey || "")) return false;
    if (Date.now() - saved.at > MEMORY_MS || saved.card.isConnected) return false;
    const input = part(card, "input");
    const source = part(card, "source");
    const target = part(card, "target");
    if (!input || !source || !target) return false;
    input.value = saved.text;
    source.value = saved.source;
    target.value = saved.target;
    card.dataset.ptrDetected = saved.detected;
    card.dataset.ptrAuto = saved.auto;
    card.dataset.ptrTouched = "1";
    if (saved.state === "pending") {
      run(card);
      return true;
    }
    setState(card, saved.state || "empty");
    setOutput(card, saved.output);
    setNote(card, saved.note, saved.kind);
    remember(card);
    return true;
  };

  const mount = (card) => {
    if (card.dataset.ptrMounted === "1") return;
    card.dataset.ptrMounted = "1";
    const copy = part(card, "copy");
    if (copy) {
      copy.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void copyText(card, copy);
      });
    }
    if (isForm(card)) {
      const input = part(card, "input");
      const source = part(card, "source");
      const target = part(card, "target");
      part(card, "go")?.addEventListener("click", () => {
        touch(card);
        run(card);
      });
      part(card, "swap")?.addEventListener("click", () => swap(card));
      input?.addEventListener("input", () => {
        touch(card);
        // An emptied box has no translation left to show.
        if (!readText(card)) run(card);
      });
      input?.addEventListener("keydown", (event) => {
        // The page's own shortcuts must not fire while someone types here.
        event.stopPropagation();
        if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
        event.preventDefault();
        touch(card);
        run(card);
      });
      source?.addEventListener("change", () => {
        card.dataset.ptrDetected = "";
        touch(card);
        run(card);
      });
      target?.addEventListener("change", () => {
        card.dataset.ptrAuto = "";
        touch(card);
        run(card);
      });
    }
    if (restore(card)) return;
    if (card.dataset.ptrState === "pending") run(card);
  };

  const scan = (root) => {
    if (!root || (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE)) return;
    if (root.matches?.(CARD_SELECTOR)) mount(root);
    root.querySelectorAll?.(CARD_SELECTOR).forEach(mount);
  };

  /** A page back from the back-forward cache may hold a card whose request never came back. */
  const resume = () => {
    document.querySelectorAll(CARD_SELECTOR).forEach((card) => {
      if (card.dataset.ptrMounted !== "1") mount(card);
      else if (card.dataset.ptrState === "pending" && !requests.has(card)) run(card);
    });
  };

  const init = () => {
    scan(document);
    const observer = new MutationObserver((records) => {
      records.forEach((record) => (record.addedNodes || []).forEach(scan));
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener("pagehide", () => {
      document.querySelectorAll(CARD_SELECTOR).forEach(cancel);
    });
    window.addEventListener("pageshow", (event) => {
      if (event.persisted) resume();
    });
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
