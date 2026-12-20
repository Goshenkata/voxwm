/**
 * A small scripted desktop for scenario tests: one workspace with a Firefox window whose one tab
 * shows pages from fake sites. Actions change it as the real thing would (a search URL opens a
 * results page, clicking a video opens it paused, "k" plays it), and the planner sees it through
 * the real view code (describeWindows + BrowserIntegration), so it reads like `voxwm view`.
 *
 * To extend: add a Site (a URL test and a page builder), or give pages more state. The planner
 * sees numbered elements ('[3] link "…"') and a "media:" line through the real BrowserIntegration.
 */
import { formatCombo } from "../../src/actions/keys.ts";
import type { AppCatalog, AppEntry } from "../../src/apps/catalog.ts";
import { FuzzyTabMatcher } from "../../src/browser/match.ts";
import {
  type BrowserServices,
  type BrowserTab,
  formatPageElement,
  type MediaControl,
  NO_MEDIA,
  NO_MEDIA_STATE,
  type PageControl,
  StaleRefError,
} from "../../src/browser/types.ts";
import type { Direction } from "../../src/core/types.ts";
import type { Desktop, WindowInfo, WorkspaceInfo } from "../../src/desktop/types.ts";
import { BrowserIntegration } from "../../src/integrations/browser.ts";
import { DesktopView } from "../../src/integrations/view.ts";

/** A page in the fake browser. */
export interface Page {
  readonly url: string;
  readonly title: string;
  /** What PageControl.elements reports: "link: Title", "button: Play (k)". */
  elements(): readonly string[];
  /** The element `label` (one of elements(), without its kind) was clicked: the page to show next. */
  click?(label: string): Page;
  /** A key was pressed with this page in front. */
  key?(combo: string): void;
  scroll?(direction: Direction): void;
  /** Media on the page: goal checks, the view's "media:" line and the media action. */
  readonly media?: "playing" | "paused";
  /** The media action played or paused it. */
  setMedia?(status: "playing" | "paused"): void;
}

export interface Site {
  matches(url: URL): boolean;
  page(url: URL, world: World): Page;
}

export interface WorldOptions {
  /** First page in the tab. */
  readonly url?: string;
  readonly sites?: readonly Site[];
  /** Page clicks that fail before they work, like a page still drawing its results. */
  readonly flakyClicks?: number;
  /** Videos start playing by themselves when opened. */
  readonly autoplay?: boolean;
  /** Searches matching this find nothing. */
  readonly noResults?: RegExp;
}

const WORKSPACE = "5";
const FIREFOX_ID = 50;
const rect = { x: 0, y: 0, width: 1920, height: 1200 };

/** "link: Foo" → "foo"; 'link "Foo"' → "foo". */
function normalizeLabel(text: string): string {
  return text
    .toLowerCase()
    .replace(/^\s*(?:link|button|field|input|checkbox|tab|menuitem)\s*[:"]?\s*/, "")
    .replace(/["'“”]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const words = (text: string) => new Set(text.split(/[^a-z0-9]+/).filter((w) => w.length > 1));

/** The element a click target means: exact, contained, or mostly the same words. */
export function matchElement(target: string, elements: readonly string[]): string | undefined {
  const wanted = normalizeLabel(target);
  const labels = elements.map((e) => ({ raw: e, label: normalizeLabel(e) }));
  const exact = labels.find((l) => l.label === wanted);
  if (exact) return exact.raw;
  const contained = labels.find(
    (l) => l.label.length > 2 && (l.label.includes(wanted) || wanted.includes(l.label)),
  );
  if (contained) return contained.raw;
  const want = words(wanted);
  let best: { raw: string; score: number } | undefined;
  for (const l of labels) {
    const have = words(l.label);
    const shared = [...want].filter((w) => have.has(w)).length;
    const score = shared / Math.max(1, Math.min(want.size, have.size));
    if (score > (best?.score ?? 0)) best = { raw: l.raw, score };
  }
  return best && best.score >= 0.6 ? best.raw : undefined;
}

/** Everything that happens in the world, in order; handy in failure messages. */
export type WorldLog = string[];

export class World {
  readonly log: WorldLog = [];
  readonly sites: readonly Site[];
  readonly autoplay: boolean;
  readonly noResults: RegExp | undefined;
  readonly windows: { -readonly [K in keyof WindowInfo]: WindowInfo[K] }[] = [];
  #page: Page;
  #back: Page[] = [];
  #forward: Page[] = [];
  #flakyClicks: number;
  /** Element of each number in the latest view. */
  #refs = new Map<number, string>();

  readonly desktop: Desktop;
  readonly browser: BrowserServices;
  readonly apps: AppCatalog;
  /** The real view code over this world: what the planner sees. */
  readonly view: DesktopView;

  constructor(options: WorldOptions = {}) {
    this.sites = options.sites ?? [YOUTUBE];
    this.autoplay = options.autoplay ?? false;
    this.noResults = options.noResults;
    this.#flakyClicks = options.flakyClicks ?? 0;
    this.#page = this.load(options.url ?? "https://www.youtube.com/");
    this.windows.push({
      id: FIREFOX_ID,
      app: "firefox",
      title: "",
      workspace: WORKSPACE,
      focused: true,
      rect,
    });
    this.desktop = this.#makeDesktop();
    this.browser = this.#makeBrowser();
    this.apps = this.#makeApps();
    this.view = new DesktopView([new BrowserIntegration(this.browser)]);
  }

  get page(): Page {
    return this.#page;
  }

  /** The video on the page is playing. */
  get playing(): boolean {
    return this.#page.media === "playing";
  }

  load(url: string): Page {
    const parsed = new URL(url);
    const site = this.sites.find((s) => s.matches(parsed));
    return site ? site.page(parsed, this) : notFound(parsed);
  }

  navigate(next: Page | string): void {
    const page = typeof next === "string" ? this.load(next) : next;
    if (page === this.#page) return;
    this.#back.push(this.#page);
    this.#forward = [];
    this.#page = page;
    this.log.push(`page: ${page.url}`);
  }

  async describe(signal = new AbortController().signal): Promise<string> {
    return this.view.describe(this.#snapshot(), signal);
  }

  #snapshot() {
    const windows = this.#windows();
    return { windows, workspaces: this.#workspaces(), focused: windows.find((w) => w.focused) };
  }

  #windows(): WindowInfo[] {
    return this.windows.map((w) =>
      w.id === FIREFOX_ID ? { ...w, title: `${this.#page.title} — Mozilla Firefox` } : w,
    );
  }

  #workspaces(): WorkspaceInfo[] {
    return [{ num: 5, name: WORKSPACE, focused: true, visible: true, output: "DP-1" }];
  }

  #firefoxFocused(): boolean {
    return this.windows.find((w) => w.focused)?.id === FIREFOX_ID;
  }

  #makeDesktop(): Desktop {
    return {
      id: "world",
      wm: {
        name: "sway",
        command: async (command) => {
          this.log.push(`wm: ${command}`);
          const focus = /\[con_id=(\d+)\] focus/.exec(command);
          if (focus) for (const w of this.windows) w.focused = w.id === Number(focus[1]);
        },
        windows: async () => this.#windows(),
        workspaces: async () => this.#workspaces(),
        focusedOutput: async () => ({ name: "DP-1", rect }),
        variables: async () => ({}),
      },
      keyboard: {
        press: async (combos) => {
          for (const combo of combos) {
            const text = formatCombo(combo);
            this.log.push(`key: ${text}`);
            if (this.#firefoxFocused()) this.#page.key?.(text);
          }
        },
        type: async (text) => void this.log.push(`type: ${text}`),
        hold: async (combo) => void this.log.push(`hold: ${formatCombo(combo)}`),
        release: async (combo) => void this.log.push(`release: ${formatCombo(combo)}`),
      },
      pointer: {
        moveTo: async (p) => void this.log.push(`move: ${p.x},${p.y}`),
        click: async (button) => void this.log.push(`mouse: ${button}`),
        scroll: async (direction) => {
          this.log.push(`scroll: ${direction}`);
          if (this.#firefoxFocused()) this.#page.scroll?.(direction);
        },
      },
      screen: { capture: async () => Buffer.from("png") },
    };
  }

  #tab(): BrowserTab {
    const { url, title } = this.#page;
    return {
      browser: "firefox",
      id: 1,
      windowId: 1,
      index: 0,
      title,
      url,
      active: true,
      windowFocused: true,
    };
  }

  #makeBrowser(): BrowserServices {
    const ROLES: Record<string, string> = { field: "textbox", text: "text" };
    const page: PageControl = {
      handles: () => true,
      // Numbered like the real page control; a new view renumbers, so old refs go stale.
      elements: async () => {
        this.#refs = new Map();
        return this.#page.elements().map((element, i) => {
          const [kind = "", ...rest] = element.split(": ");
          this.#refs.set(i + 1, element);
          return formatPageElement({
            ref: i + 1,
            role: ROLES[kind] ?? kind,
            name: rest.join(": "),
          });
        });
      },
      act: async (browser, action, signal) => {
        const element = this.#refs.get(action.ref);
        if (!element) throw new StaleRefError(action.ref);
        this.log.push(`act: ${action.kind} [${action.ref}] ${element}`);
        if (action.kind === "click" && !(await page.click(browser, element, signal)))
          throw new Error(`clicking [${action.ref}] did nothing`);
      },
      click: async (_browser, target) => {
        if (this.#flakyClicks > 0) {
          this.#flakyClicks--;
          this.log.push(`click failed: ${target}`);
          return false;
        }
        const element = matchElement(target, this.#page.elements());
        this.log.push(`click: ${target} -> ${element ?? "nothing"}`);
        if (!element || !this.#page.click) return false;
        const label = element.replace(/^[a-z]+: /, "");
        this.navigate(this.#page.click(label));
        return true;
      },
    };
    const media: MediaControl = {
      handles: () => true,
      state: async () => {
        const status = this.#page.media;
        return status ? { ...NO_MEDIA_STATE, status, duration: 245 } : NO_MEDIA_STATE;
      },
      command: async (_browser, op) => {
        const current = this.#page.media;
        if (!current || !this.#page.setMedia) return "no-media";
        const next =
          op === "play"
            ? "playing"
            : op === "pause"
              ? "paused"
              : op === "toggle"
                ? current === "playing"
                  ? "paused"
                  : "playing"
                : current;
        this.log.push(`media: ${op}`);
        this.#page.setMedia(next);
        return "done";
      },
      keys: NO_MEDIA.keys,
    };
    return {
      matcher: new FuzzyTabMatcher(0.4),
      strictMatcher: new FuzzyTabMatcher(0.4),
      page,
      media,
      tabs: {
        tabs: async () => [this.#tab()],
        connected: async () => ["firefox"],
        activate: async () => void this.log.push("tab: activate"),
        activateNumber: async () => void this.log.push("tab: activate number"),
        close: async () => void this.log.push("tab: close"),
        open: async (_b, url) => this.navigate(url),
        search: async (_b, query) =>
          this.navigate(`https://www.google.com/search?q=${encodeURIComponent(query)}`),
        history: async (_b, direction, count) => {
          let moved = 0;
          for (; moved < count; moved++) {
            const [from, to] =
              direction === "back" ? [this.#back, this.#forward] : [this.#forward, this.#back];
            const next = from.pop();
            if (!next) break;
            to.push(this.#page);
            this.#page = next;
          }
          if (moved === 0) throw new Error(`can't go ${direction}`);
          this.log.push(`history: ${direction} ${moved}`);
          return moved;
        },
      },
    };
  }

  #makeApps(): AppCatalog {
    const entries: AppEntry[] = ["Firefox", "kitty"].map((name) => ({
      id: `${name.toLowerCase()}.desktop`,
      name,
      keywords: [],
      launch: { kind: "command", argv: [name.toLowerCase()] },
    }));
    return {
      find: (q) => entries.find((e) => e.name.toLowerCase() === q.toLowerCase().trim()),
      names: () => entries.map((e) => e.name),
      windowNames: (q) => (/^(?:the |my )?terminal$/.test(q) ? ["kitty"] : []),
      launch: (app) => {
        this.log.push(`launch: ${app.name}`);
        if (app.name === "Firefox") return; // already open: it reuses the window
        const id = 60 + this.windows.length;
        for (const w of this.windows) w.focused = false;
        this.windows.push({
          id,
          app: "kitty",
          title: "~",
          workspace: WORKSPACE,
          focused: true,
          rect,
        });
      },
    };
  }
}

function notFound(url: URL): Page {
  return { url: url.href, title: `${url.hostname} - not found`, elements: () => [] };
}

const capitalize = (text: string) => text.replace(/\b\w/g, (c) => c.toUpperCase());

/** Three plausible results for a search. */
export function videosFor(query: string): string[] {
  const q = capitalize(query.trim());
  return [`Best of ${q} - 3 Hour Mix`, `${q} for Studying and Focus`, `Live ${q} Session`];
}

/** A video page: paused unless the world autoplays; "k" or the Play/Pause button toggles it. */
function videoPage(url: string, title: string, world: World): Page {
  let media: "playing" | "paused" = world.autoplay ? "playing" : "paused";
  const page: Page = {
    url,
    title: `${title} - YouTube`,
    get media() {
      return media;
    },
    setMedia: (status) => {
      media = status;
    },
    elements: () => [
      "link: Home",
      "field: Search",
      `button: ${media === "playing" ? "Pause" : "Play"} (k)`,
      "button: Mute (m)",
      "button: Next (SHIFT+n)",
      "button: Full screen (f)",
      "link: Jazz Channel",
      "button: Subscribe",
    ],
    click: (label) => {
      if (/^(?:play|pause) \(k\)$/i.test(label)) media = media === "playing" ? "paused" : "playing";
      if (label === "Home") return world.load("https://www.youtube.com/");
      return page;
    },
    key: (combo) => {
      if (combo === "k" || combo === "space") media = media === "playing" ? "paused" : "playing";
    },
  };
  return page;
}

function resultsPage(url: URL, world: World): Page {
  const query = url.searchParams.get("search_query") ?? "";
  const videos = world.noResults?.test(query) ? [] : videosFor(query);
  return {
    url: url.href,
    title: `${query} - YouTube`,
    elements: () => [
      "link: Home",
      "field: Search",
      "button: Search",
      ...(videos.length ? videos.map((v) => `link: ${v}`) : ["text: No results found"]),
    ],
    click: (label) => {
      const index = videos.indexOf(label);
      if (index < 0) return world.load(url.href);
      return videoPage(`https://www.youtube.com/watch?v=v${index}${query.length}`, label, world);
    },
  };
}

export const YOUTUBE: Site = {
  matches: (url) => url.hostname.endsWith("youtube.com"),
  page: (url, world) => {
    if (url.pathname === "/results") return resultsPage(url, world);
    if (url.pathname === "/watch") return videoPage(url.href, "Video", world);
    return {
      url: url.href,
      title: "YouTube",
      elements: () => ["link: Home", "field: Search", "button: Search", "link: Trending"],
    };
  },
};
