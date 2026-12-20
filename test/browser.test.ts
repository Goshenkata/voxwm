import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { NativeTabSource } from "../src/browser/bridge.ts";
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
import type { BrowserName, ExtensionChannel, PageControl } from "../src/browser/types.ts";
import type { OllamaClient } from "../src/llm/ollama.ts";
import { TABS, tab } from "./helpers.ts";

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
    toHost.write(encodeMessage({ type: "hello", browser: "firefox" }));
    void (async () => {
      for await (const message of decodeMessages(fromHost)) {
        const { id, op, args } = message as { id: number; op: string; args: { tabId?: number } };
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
    await expect(source.close(tab({ id: 9, title: "x" }), signal())).rejects.toThrow(/No tab/);
    await expect(source.open("chromium", "https://a.b", true, signal())).rejects.toThrow(
      /not connected/,
    );
  });

  it("reports no browsers when none is running", async () => {
    const source = new NativeTabSource("/nonexistent-voxwm-dir");
    expect(await source.tabs(signal())).toEqual([]);
    expect(await source.connected(signal())).toEqual([]);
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

  it("returns the element list and ignores malformed answers", async () => {
    const good = new ExtensionPageControl(channel(() => ["link: English"]).c, ["firefox"]);
    expect(await good.elements("firefox", signal())).toEqual(["link: English"]);
    const bad = new ExtensionPageControl(channel(() => ({ x: 1 })).c, ["firefox"]);
    expect(await bad.elements("firefox", signal())).toEqual([]);
  });

  it("routes each browser to the control that handles it", async () => {
    const control = (name: BrowserName): PageControl => ({
      handles: (b) => b === name,
      click: async () => true,
      elements: async () => [`from ${name}`],
    });
    const routed = new RoutedPageControl([control("chromium"), control("firefox")]);
    expect(await routed.elements("firefox", signal())).toEqual(["from firefox"]);
    expect(await routed.elements("chromium", signal())).toEqual(["from chromium"]);
    expect(new RoutedPageControl([control("chromium")]).handles("firefox")).toBe(false);
  });
});
