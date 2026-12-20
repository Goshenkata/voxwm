/**
 * voxwm browser bridge. Connects to the local `voxwm` native messaging host and answers its
 * requests: list, switch, close and open tabs, search, go back and forward in the active tab's
 * history, and (where the build has page access, i.e. Firefox) list the active page's buttons,
 * links and fields and click one by name, and read or control the page's video and audio). Page
 * access only happens when voxwm asks, only in the active tab of the focused window, and returns
 * element names and media state only. No network requests are made.
 *
 * Shared by the Chromium (MV3 service worker) and Firefox (MV2 background page) builds.
 */
const api = globalThis.browser ?? globalThis.chrome;
const BROWSER = navigator.userAgent.includes("Firefox") ? "firefox" : "chromium";
const HOST = "voxwm";

let port;
let retryMs = 1000;

function connect() {
  try {
    port = api.runtime.connectNative(HOST);
  } catch (error) {
    console.warn("voxwm: cannot start the native host", error);
    return scheduleReconnect();
  }
  port.onMessage.addListener(onRequest);
  port.onDisconnect.addListener(() => {
    console.warn("voxwm: host disconnected", api.runtime.lastError?.message ?? "");
    port = undefined;
    scheduleReconnect();
  });
  port.postMessage({ type: "hello", browser: BROWSER });
  retryMs = 1000;
}

function scheduleReconnect() {
  setTimeout(connect, retryMs);
  retryMs = Math.min(retryMs * 2, 60_000);
}

async function focusedWindowId() {
  const window = await api.windows.getLastFocused({ windowTypes: ["normal"] });
  return window?.id;
}

function describeTab(tab, focusedWindow) {
  return {
    id: tab.id,
    windowId: tab.windowId,
    index: tab.index,
    title: tab.title ?? "",
    url: tab.url ?? "",
    active: tab.active,
    windowFocused: tab.windowId === focusedWindow,
  };
}

async function activate(tabId) {
  const tab = await api.tabs.update(tabId, { active: true });
  await api.windows.update(tab.windowId, { focused: true });
  return describeTab(tab, tab.windowId);
}

async function activeTab() {
  const [tab] = await api.tabs.query({ active: true, windowId: await focusedWindowId() });
  return tab;
}

/**
 * Runs inside the page (serialized by scripting.executeScript, so it must be self-contained).
 * op "elements": the visible controls as "kind: name" lines, for the planner.
 * op "click": clicks the control best matching `target`: an exact name, then a name containing it,
 * then any visible text containing it. Returns the clicked element's name, or null.
 */
function voxwmPage({ op, target, limit = 60 }) {
  const SELECTOR = [
    "a[href]",
    "button",
    'input:not([type="hidden"])',
    "textarea",
    "select",
    "summary",
    '[contenteditable="true"]',
    '[contenteditable=""]',
    ...[
      "button",
      "link",
      "tab",
      "menuitem",
      "checkbox",
      "radio",
      "option",
      "switch",
      "textbox",
      "searchbox",
      "combobox",
    ].map((role) => `[role="${role}"]`),
  ].join(",");
  const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const onScreen = (el) => {
    const box = el.getBoundingClientRect();
    return box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth;
  };
  const names = (el) => {
    const out = [];
    const ids = el.getAttribute("aria-labelledby");
    if (ids)
      out.push(ids.split(/\s+/).map((id) => document.getElementById(id)?.innerText ?? "").join(" "));
    out.push(el.getAttribute("aria-label"));
    if (el.labels) for (const label of el.labels) out.push(label.innerText);
    out.push(el.innerText);
    if (el.type === "submit" || el.type === "button") out.push(el.value);
    out.push(el.placeholder, el.getAttribute("title"), el.querySelector?.("img[alt]")?.alt);
    return out.map(clean).filter(Boolean);
  };
  const kind = (el) => {
    const role = el.getAttribute("role");
    if (role) return role;
    if (el.tagName === "A") return "link";
    if (el.tagName === "INPUT")
      return ["submit", "button", "reset"].includes(el.type) ? "button" : el.type || "field";
    return el.tagName.toLowerCase();
  };
  const controls = [...document.querySelectorAll(SELECTOR)].filter(shown);

  if (op === "elements") {
    const seen = new Set();
    const lines = [];
    for (const el of controls) {
      if (!onScreen(el)) continue;
      const name = names(el)[0]?.slice(0, 60);
      const line = name && `${kind(el)}: ${name}`;
      if (line && !seen.has(line)) {
        seen.add(line);
        lines.push(line);
      }
      if (lines.length >= limit) break;
    }
    return lines;
  }

  if (op !== "click") throw new Error(`unknown page request: ${op}`);
  const want = clean(target).toLowerCase();
  if (!want) return null;
  // On-screen matches first, then the rest of the page in document order.
  const byScreen = (list) => [...list.filter(onScreen), ...list.filter((el) => !onScreen(el))];
  const lowered = controls.map((el) => [el, names(el).map((n) => n.toLowerCase())]);
  const exact = lowered.filter(([, n]) => n.some((x) => x === want)).map(([el]) => el);
  const partial = lowered.filter(([, n]) => n.some((x) => x.includes(want))).map(([el]) => el);
  let found = byScreen(exact)[0] ?? byScreen(partial)[0];
  if (!found) {
    // Text that isn't a known control, like a clickable <div>: click its nearest control, or itself.
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const hits = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (parent && clean(node.data).toLowerCase().includes(want) && shown(parent))
        hits.push(parent.closest(SELECTOR) ?? parent);
    }
    found = byScreen(hits)[0];
  }
  if (!found) return null;

  found.scrollIntoView({ block: "center", inline: "center" });
  const box = found.getBoundingClientRect();
  const at = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: box.left + box.width / 2,
    clientY: box.top + box.height / 2,
    button: 0,
  };
  found.dispatchEvent(new PointerEvent("pointerdown", { ...at, buttons: 1 }));
  found.dispatchEvent(new MouseEvent("mousedown", { ...at, buttons: 1 }));
  found.focus?.({ preventScroll: true });
  found.dispatchEvent(new PointerEvent("pointerup", at));
  found.dispatchEvent(new MouseEvent("mouseup", at));
  found.click();
  return names(found)[0] ?? kind(found);
}

/**
 * Runs inside the page (serialized by scripting.executeScript, so it must be self-contained).
 * The media element's state, and play/pause/seek/mute/next on it. A copy of `pageMedia` in
 * src/browser/media.ts, which Chromium runs through Playwright: test/media.test.ts runs both.
 */
async function voxwmMedia({ op, seconds }) {
  const w = window;
  const memory = w.__voxwmMedia ?? { handlers: {}, blocked: false };
  if (!w.__voxwmMedia) {
    w.__voxwmMedia = memory;
    // Pages set media session handlers but can't be asked for them; remember the ones set from now on.
    try {
      const session = navigator.mediaSession;
      const original = session.setActionHandler.bind(session);
      session.setActionHandler = (action, handler) => {
        memory.handlers[action] = handler;
        return original(action, handler);
      };
    } catch {
      // A sandboxed script world can't patch the page's session: next/previous use keys then.
    }
  }

  const area = (el) => {
    const box = el.getBoundingClientRect();
    const width = Math.min(box.right, innerWidth) - Math.max(box.left, 0);
    const height = Math.min(box.bottom, innerHeight) - Math.max(box.top, 0);
    return width > 0 && height > 0 ? width * height : 0;
  };
  const visible = (el) => {
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none";
  };
  const media = [...document.querySelectorAll("video, audio")].filter(
    (el) => el.currentSrc || el.srcObject || el.getAttribute("src") || el.querySelector("source"),
  );
  const videos = media
    .filter((el) => el.tagName === "VIDEO" && visible(el) && area(el) >= 64 * 64)
    .sort((a, b) => area(b) - area(a));
  const el =
    videos[0] ??
    media.find((m) => !m.paused && !m.ended) ??
    media.find((m) => m.tagName === "AUDIO") ??
    media[0];
  if (!el) return { found: false };

  const snapshot = () => {
    const status = el.ended ? "ended" : el.paused ? "paused" : "playing";
    if (status === "playing") memory.blocked = false;
    const waitingForClick =
      el.paused &&
      !el.ended &&
      el.currentTime === 0 &&
      el.hasAttribute("autoplay") &&
      navigator.userActivation?.hasBeenActive === false;
    return {
      status,
      muted: el.muted || el.volume === 0,
      currentTime: el.currentTime,
      duration: Number.isFinite(el.duration) ? el.duration : null,
      autoplayBlocked: memory.blocked || waitingForClick,
    };
  };
  const result = (extra = {}) => ({ found: true, ...extra, state: snapshot() });

  const play = async () => {
    try {
      // play() settles once playback starts, which a slow connection can delay: don't wait for it.
      await Promise.race([el.play(), new Promise((resolve) => setTimeout(resolve, 3000))]);
    } catch (error) {
      const name = error.name;
      if (name === "NotAllowedError") {
        memory.blocked = true;
        return result({
          error: "the browser blocked playback until you click on the page (autoplay policy)",
        });
      }
      return result({ error: `the page would not play: ${(error).message ?? name}` });
    }
    return result();
  };

  switch (op) {
    case "state":
      return result();
    case "play":
      return play();
    case "pause":
      el.pause();
      return result();
    case "toggle":
      if (el.paused || el.ended) return play();
      el.pause();
      return result();
    case "seek": {
      if (typeof seconds !== "number" || !Number.isFinite(seconds))
        return result({ error: "seek needs a number of seconds" });
      const end = Number.isFinite(el.duration) ? el.duration : Number.POSITIVE_INFINITY;
      el.currentTime = Math.min(Math.max(el.currentTime + seconds, 0), end);
      return result();
    }
    case "mute":
    case "unmute":
      el.muted = op === "mute";
      return result();
    case "next":
    case "previous": {
      const handler = memory.handlers[op === "next" ? "nexttrack" : "previoustrack"];
      if (typeof handler !== "function") return result({ handled: false });
      handler({ action: op === "next" ? "nexttrack" : "previoustrack" });
      return result({ handled: true });
    }
    default:
      return result({ error: `unknown media request: ${op}` });
  }
}

/** Most history steps one request may take, matching the daemon's limit. */
const MAX_HISTORY_STEPS = 10;

/**
 * Waits for a back/forward call to be accepted, but not for a slow page to load (Firefox may
 * resolve only once the page is shown). Rejects when the call itself fails, e.g. no history.
 */
function accepted(call, ms = 250) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    Promise.resolve(call).then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Goes back or forward `count` pages in the focused window's active tab. Browsers queue repeated
 * calls the way they queue repeated clicks on the back button. Stops early, without failing, when
 * the history runs out after at least one step; returns how many steps were taken.
 */
async function navigateHistory({ direction, count = 1 }) {
  if (direction !== "back" && direction !== "forward")
    throw new Error(`unknown history direction: ${direction}`);
  const times = Math.min(Math.max(Math.trunc(Number(count)) || 1, 1), MAX_HISTORY_STEPS);
  const tab = await activeTab();
  if (!tab) throw new Error("no active tab");
  let taken = 0;
  for (; taken < times; taken++) {
    try {
      await accepted(
        direction === "back" ? api.tabs.goBack(tab.id) : api.tabs.goForward(tab.id),
      );
    } catch (error) {
      if (taken === 0) throw error;
      break;
    }
  }
  return { tabId: tab.id, direction, count: taken };
}

async function inActivePage(args, func = voxwmPage) {
  if (!api.scripting) throw new Error("this browser build has no page access");
  const tab = await activeTab();
  if (!tab) throw new Error("no active tab");
  const [frame] = await api.scripting.executeScript({
    target: { tabId: tab.id },
    func,
    args: [args],
  });
  return frame?.result ?? null;
}

const OPS = {
  async tabs() {
    const focused = await focusedWindowId();
    const tabs = await api.tabs.query({ windowType: "normal" });
    return tabs.map((tab) => describeTab(tab, focused));
  },
  activate: ({ tabId }) => activate(tabId),
  /** 1-based position in the focused window; 9 is the last tab, as with Ctrl+9. */
  async activateNumber({ number }) {
    const tabs = await api.tabs.query({ windowId: await focusedWindowId() });
    const tab = number >= 9 ? tabs.at(-1) : tabs[number - 1];
    if (!tab) throw new Error(`there is no tab ${number}`);
    return activate(tab.id);
  },
  async close({ tabId }) {
    await api.tabs.remove(tabId);
    return null;
  },
  async open({ url, newTab }) {
    const current = await activeTab();
    const tab =
      newTab || !current
        ? await api.tabs.create({ url, windowId: current?.windowId })
        : await api.tabs.update(current.id, { url });
    return describeTab(tab, tab.windowId);
  },
  history: (args) => navigateHistory(args),
  pageElements: ({ limit }) => inActivePage({ op: "elements", limit }),
  pageClick: ({ target }) => inActivePage({ op: "click", target }),
  media: ({ op, seconds }) => inActivePage({ op, seconds }, voxwmMedia),
  async search({ query }) {
    const current = await activeTab();
    if (BROWSER === "firefox") await api.search.search({ query, tabId: current?.id });
    else await api.search.query({ text: query, disposition: "CURRENT_TAB" });
    return null;
  },
};

async function onRequest(message) {
  const { id, op, args } = message ?? {};
  const handler = OPS[op];
  try {
    if (!handler) throw new Error(`unknown request: ${op}`);
    port?.postMessage({ id, ok: true, result: await handler(args ?? {}) });
  } catch (error) {
    port?.postMessage({ id, ok: false, error: String(error?.message ?? error) });
  }
}

// Wake at browser start (Chromium service workers only run for registered events).
api.runtime.onStartup.addListener(() => {});
api.runtime.onInstalled.addListener(() => {});
connect();
