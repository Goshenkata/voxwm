import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { NativeTabSource, NO_TABS } from "../src/browser/bridge.ts";
import { ExtensionPageControl, RoutedPageControl } from "../src/browser/extension-page.ts";
import { runHost } from "../src/browser/host.ts";
import { chromiumExtensionId } from "../src/browser/install.ts";
import {
  ChainTabMatcher,
  cleanTabQuery,
  EmbeddingTabMatcher,
  FuzzyTabMatcher,
} from "../src/browser/match.ts";
import { decodeMessages, encodeMessage } from "../src/browser/native-messaging.ts";
import { cleanTarget } from "../src/browser/page.ts";
import { dryRunBrowser } from "../src/browser/services.ts";
import {
  type BrowserName,
  describePageAction,
  type ExtensionChannel,
  formatPageElement,
  type PageControl,
  StaleRefError,
} from "../src/browser/types.ts";
import type { OllamaClient } from "../src/llm/ollama.ts";
import { fakeBrowser, TABS, tab } from "./helpers.ts";

const signal = () => AbortSignal.timeout(5_000);

describe("native messaging framing", () => {
  it("round-trips messages split across chunks", async () => {
    const bytes = Buffer.concat([encodeMessage({ a: 1 }), encodeMessage({ b: "ü" })]);
    async function* chunks() {
      for (let i = 0; i < bytes.length; i += 3) yield bytes.subarray(i, i + 3);
    }
    const out: unknown[] = [];
    for await (const message of decodeMessages(chunks())) out.push(message);
    expect(out).toEqual([{ a: 1 }, { b: "ü" }]);
  });
});

describe("host and tab source", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it("relays daemon requests to the extension and back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-browser-"));
    process.env.VOXWM_BROWSER_DIR = dir;
    const toHost = new PassThrough();
    const fromHost = new PassThrough();
    const host = runHost({ input: toHost, write: (chunk) => fromHost.write(chunk), log: () => {} });
    cleanups.push(async () => {
      toHost.end();
      await host;
      delete process.env.VOXWM_BROWSER_DIR;
      await rm(dir, { recursive: true, force: true });
    });

    // A fake extension: says hello, then answers each request.
    const historyRequests: { direction?: string; count?: number }[] = [];
    toHost.write(encodeMessage({ type: "hello", browser: "firefox" }));
    void (async () => {
      for await (const message of decodeMessages(fromHost)) {
        const { id, op, args } = message as {
          id: number;
          op: string;
          args: { tabId?: number; direction?: string; count?: number };
        };
        if (op === "history") {
          historyRequests.push({ direction: args.direction, count: args.count });
          const count = args.count ?? 1;
          toHost.write(
            encodeMessage({ id, ok: true, result: { tabId: 1, direction: args.direction, count } }),
          );
          continue;
        }
        const result = op === "tabs" ? [{ ...TABS[0], browser: undefined }] : null;
        const ok = op !== "close" || args.tabId === 1;
        toHost.write(encodeMessage(ok ? { id, ok, result } : { id, ok, error: "No tab with id" }));
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const source = new NativeTabSource(dir);
    expect(await source.connected(signal())).toEqual(["firefox"]);
    const tabs = await source.tabs(signal());
    expect(tabs).toHaveLength(1);
    expect(tabs[0]).toMatchObject({ browser: "firefox", id: 1, title: TABS[0]?.title });
    await source.close(tab({ id: 1, title: "x" }), signal());
    expect(await source.history("firefox", "back", 1, signal())).toBe(1);
    expect(await source.history("firefox", "forward", 3, signal())).toBe(3);
    expect(historyRequests).toEqual([
      { direction: "back", count: 1 },
      { direction: "forward", count: 3 },
    ]);
    await expect(source.close(tab({ id: 9, title: "x" }), signal())).rejects.toThrow(/No tab/);
    await expect(source.open("chromium", "https://a.b", true, signal())).rejects.toThrow(
      /not connected/,
    );
    await expect(source.history("chromium", "back", 1, signal())).rejects.toThrow(/not connected/);
  });

  it("explains when an installed extension predates history support", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-browser-old-"));
    process.env.VOXWM_BROWSER_DIR = dir;
    const toHost = new PassThrough();
    const fromHost = new PassThrough();
    const host = runHost({ input: toHost, write: (chunk) => fromHost.write(chunk), log: () => {} });
    cleanups.push(async () => {
      toHost.end();
      await host;
      delete process.env.VOXWM_BROWSER_DIR;
      await rm(dir, { recursive: true, force: true });
    });

    toHost.write(encodeMessage({ type: "hello", browser: "firefox" }));
    void (async () => {
      for await (const message of decodeMessages(fromHost)) {
        const { id, op } = message as { id: number; op: string };
        toHost.write(encodeMessage({ id, ok: false, error: `unknown request: ${op}` }));
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const source = new NativeTabSource(dir);
    await expect(source.history("firefox", "back", 1, signal())).rejects.toThrow(
      /out of date \(voxwm browser install\)/,
    );
  });

  it("reports no browsers when none is running", async () => {
    const source = new NativeTabSource("/nonexistent-voxwm-dir");
    expect(await source.tabs(signal())).toEqual([]);
    expect(await source.connected(signal())).toEqual([]);
    await expect(NO_TABS.history("firefox", "back", 1, signal())).rejects.toThrow(
      /browser integration is off/,
    );
  });
});

describe("dryRunBrowser", () => {
  it("logs history navigation without calling the real tab source", async () => {
    const { browser: real, calls } = fakeBrowser();
    const logged: string[] = [];
    const dry = dryRunBrowser(real, (line) => logged.push(line));
    expect(await dry.tabs.history("firefox", "back", 1, signal())).toBe(1);
    expect(await dry.tabs.history("chromium", "forward", 3, signal())).toBe(3);
    expect(logged).toEqual(["tab: firefox back", "tab: chromium forward 3 pages"]);
    expect(calls).toEqual([]);
  });
});

describe("extension background history op", () => {
  const source = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");

  function loadExtension(options: {
    activeTab?: { id: number; windowId: number } | undefined;
    goBack?: (tabId: number) => Promise<void>;
    goForward?: (tabId: number) => Promise<void>;
  }) {
    let onMessage: ((msg: unknown) => Promise<void> | void) | undefined;
    const sent: unknown[] = [];
    const port = {
      onMessage: {
        addListener: (fn: (msg: unknown) => void) => {
          onMessage = fn;
        },
      },
      onDisconnect: { addListener: () => {} },
      postMessage: (msg: unknown) => sent.push(msg),
    };
    const browser = {
      runtime: {
        connectNative: () => port,
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: () => {} },
      },
      windows: {
        getLastFocused: async () => ({ id: options.activeTab?.windowId ?? 1 }),
      },
      tabs: {
        query: async () => (options.activeTab ? [options.activeTab] : []),
        goBack: options.goBack ?? (async () => {}),
        goForward: options.goForward ?? (async () => {}),
      },
    };
    const context: Record<string, unknown> = {
      browser,
      navigator: { userAgent: "Firefox" },
      console: { warn: () => {} },
      setTimeout,
      clearTimeout,
    };
    context.globalThis = context;
    runInNewContext(source, context);

    let nextId = 1;
    async function request(op: string, args: object = {}) {
      const id = nextId++;
      const before = sent.length;
      await onMessage?.({ id, op, args });
      return sent.slice(before).find((m) => (m as { id?: number }).id === id) as {
        id: number;
        ok: boolean;
        result?: unknown;
        error?: string;
      };
    }
    return { request };
  }

  it("navigates back and forward in the active tab, including multiple steps", async () => {
    const calls: string[] = [];
    const { request } = loadExtension({
      activeTab: { id: 42, windowId: 7 },
      goBack: async (id) => void calls.push(`back:${id}`),
      goForward: async (id) => void calls.push(`forward:${id}`),
    });

    expect(await request("history", { direction: "back" })).toEqual({
      id: 1,
      ok: true,
      result: { tabId: 42, direction: "back", count: 1 },
    });
    expect(await request("history", { direction: "forward", count: 3 })).toEqual({
      id: 2,
      ok: true,
      result: { tabId: 42, direction: "forward", count: 3 },
    });
    expect(calls).toEqual(["back:42", "forward:42", "forward:42", "forward:42"]);
  });

  it("stops early without failing when history runs out after at least one step", async () => {
    let calls = 0;
    const { request } = loadExtension({
      activeTab: { id: 5, windowId: 1 },
      goBack: async () => {
        calls++;
        if (calls > 2) throw new Error("Cannot go back");
      },
    });
    expect(await request("history", { direction: "back", count: 5 })).toEqual({
      id: 1,
      ok: true,
      result: { tabId: 5, direction: "back", count: 2 },
    });
  });

  it("clamps excessive counts and reports errors on the first step or missing active tab", async () => {
    let calls = 0;
    const clamped = loadExtension({
      activeTab: { id: 1, windowId: 1 },
      goBack: async () => {
        calls++;
      },
    });
    expect(await clamped.request("history", { direction: "back", count: 99 })).toMatchObject({
      ok: true,
      result: { count: 10 },
    });
    expect(calls).toBe(10);

    const noTab = loadExtension({ activeTab: undefined });
    expect(await noTab.request("history", { direction: "back" })).toMatchObject({
      ok: false,
      error: "no active tab",
    });

    const badDir = loadExtension({ activeTab: { id: 1, windowId: 1 } });
    expect(await badDir.request("history", { direction: "sideways" })).toMatchObject({
      ok: false,
      error: "unknown history direction: sideways",
    });

    const immediateFail = loadExtension({
      activeTab: { id: 1, windowId: 1 },
      goForward: async () => {
        throw new Error("no forward history");
      },
    });
    expect(
      await immediateFail.request("history", { direction: "forward", count: 2 }),
    ).toMatchObject({ ok: false, error: "no forward history" });
  });
});

describe("tab matching", () => {
  const fuzzy = new FuzzyTabMatcher(0.4);

  it.each([
    ["github", 1],
    ["the readme tab", 1],
    ["gmail", 2],
    ["the youtube one", 3],
  ])("fuzzy %j → tab %i", async (query, id) => {
    expect((await fuzzy.find(query, TABS))?.id).toBe(id);
  });

  it("fuzzy finds nothing for unrelated words", async () => {
    expect(await fuzzy.find("weather", TABS)).toBeUndefined();
    expect(cleanTabQuery("the GitHub tab")).toBe("github");
  });

  /** An embedding client where each text's vector is chosen by a keyword in it. */
  function fakeEmbeddings(vectors: Record<string, number[]>): OllamaClient {
    return {
      embed: async (_model: string, input: readonly string[]) =>
        input.map(
          (text) => Object.entries(vectors).find(([key]) => text.includes(key))?.[1] ?? [0, 0, 1],
        ),
    } as unknown as OllamaClient;
  }

  it("embeddings need a minimum similarity and a clear winner", async () => {
    const client = fakeEmbeddings({
      "query: email": [1, 0, 0],
      Gmail: [0.9, 0.1, 0],
      YouTube: [0.1, 1, 0],
      README: [0, 0.2, 1],
      "query: weather": [-1, 0, 0], // unrelated to every tab
    });
    const matcher = new EmbeddingTabMatcher(client, {
      model: "m",
      minSimilarity: 0.5,
      minMargin: 0.05,
      timeoutMs: 1000,
    });
    expect((await matcher.find("my email", TABS, signal()))?.id).toBe(2);
    expect(await matcher.find("weather", TABS, signal())).toBeUndefined();
    const chain = new ChainTabMatcher([fuzzy, matcher]);
    expect((await chain.find("youtube", TABS, signal()))?.id).toBe(3); // fuzzy answers first
  });
});

describe("helpers", () => {
  it("derives the Chromium extension id from its key", () => {
    // The id Chromium shows for extension/manifest.chromium.json.
    const key = JSON.parse(
      readFileSync(new URL("../extension/manifest.chromium.json", import.meta.url), "utf8"),
    ).key;
    expect(chromiumExtensionId(key)).toBe("fbhmphihodijjmgchggngdafgffppoff");
  });

  it.each([
    ["the sign in button", "sign in"],
    ['"Search"', "Search"],
    ["on the English link", "English"],
  ])("cleanTarget(%j) = %j", (target, expected) => expect(cleanTarget(target)).toBe(expected));
});

describe("page control through the extension", () => {
  const channel = (answer: (op: string, args: object) => unknown) => {
    const requests: string[] = [];
    const c: ExtensionChannel = {
      request: async (browser, op, args) => {
        requests.push(`${browser} ${op} ${JSON.stringify(args)}`);
        return answer(op, args);
      },
    };
    return { c, requests };
  };
  const signal = () => new AbortController().signal;

  it("asks the extension to click the cleaned-up name", async () => {
    const { c, requests } = channel(() => "Sign in");
    const page = new ExtensionPageControl(c, ["firefox"]);
    expect(page.handles("firefox")).toBe(true);
    expect(page.handles("chromium")).toBe(false);
    expect(await page.click("firefox", "the Sign in button", signal())).toBe(true);
    expect(requests).toEqual(['firefox pageClick {"target":"Sign in"}']);
  });

  it("reports no match, and pages it can't script, as nothing clicked", async () => {
    const none = new ExtensionPageControl(channel(() => null).c, ["firefox"]);
    expect(await none.click("firefox", "nope", signal())).toBe(false);
    const refused = new ExtensionPageControl(
      {
        request: async () => {
          throw new Error("Missing host permission for the tab");
        },
      },
      ["firefox"],
    );
    expect(await refused.click("firefox", "x", signal())).toBe(false);
    expect(await refused.elements("firefox", signal())).toEqual([]);
  });

  it("formats the numbered element list and ignores malformed answers", async () => {
    const { c, requests } = channel(() => [
      { ref: 1, role: "link", name: "English" },
      { ref: 2, role: "textbox", name: 'Search "x"', value: "jazz" },
      { ref: 3, role: "textbox", name: "Empty", value: "" },
    ]);
    const good = new ExtensionPageControl(c, ["firefox"]);
    expect(await good.elements("firefox", signal(), 40)).toEqual([
      '[1] link "English"',
      `[2] textbox "Search 'x'" = "jazz"`,
      '[3] textbox "Empty"',
    ]);
    expect(requests).toEqual(['firefox pageElements {"limit":40}']);
    const bad = new ExtensionPageControl(channel(() => ({ x: 1 })).c, ["firefox"]);
    expect(await bad.elements("firefox", signal())).toEqual([]);
  });

  it("sends ref actions to the extension and turns stale answers into StaleRefError", async () => {
    const answers = [
      { ok: true },
      { ok: false, stale: true },
      { ok: false, error: "not a select" },
    ];
    const { c, requests } = channel(() => answers.shift());
    const page = new ExtensionPageControl(c, ["firefox"]);
    await page.act("firefox", { kind: "fill", ref: 4, text: "jazz" }, signal());
    expect(requests).toEqual(['firefox pageAct {"action":{"kind":"fill","ref":4,"text":"jazz"}}']);
    await expect(page.act("firefox", { kind: "click", ref: 9 }, signal())).rejects.toBeInstanceOf(
      StaleRefError,
    );
    await expect(
      page.act("firefox", { kind: "select", ref: 2, option: "x" }, signal()),
    ).rejects.toThrow("not a select");
    const odd = new ExtensionPageControl(channel(() => "?").c, ["firefox"]);
    await expect(odd.act("firefox", { kind: "focus", ref: 1 }, signal())).rejects.toThrow();
  });

  it("formats page elements and actions", () => {
    expect(formatPageElement({ ref: 12, role: "button", name: "Play" })).toBe('[12] button "Play"');
    expect(describePageAction({ kind: "scroll", ref: 3, direction: "down", amount: 2 })).toBe(
      "scroll down 2 at [3]",
    );
  });

  it("routes each browser to the control that handles it", async () => {
    const control = (name: BrowserName): PageControl => ({
      handles: (b) => b === name,
      click: async () => true,
      elements: async () => [`from ${name}`],
      act: async () => {},
    });
    const routed = new RoutedPageControl([control("chromium"), control("firefox")]);
    expect(await routed.elements("firefox", signal())).toEqual(["from firefox"]);
    expect(await routed.elements("chromium", signal())).toEqual(["from chromium"]);
    expect(new RoutedPageControl([control("chromium")]).handles("firefox")).toBe(false);
  });
});
