/**
 * voxwm browser bridge. Connects to the local `voxwm` native messaging host and answers its
 * requests about tabs: list, switch, close, open an address, search. Nothing else: no page
 * content is read here, and no network requests are made.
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
