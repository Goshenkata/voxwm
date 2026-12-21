/**
 * Numbered page elements and ref-based actions against a real headless Chromium and a local test
 * page: the Playwright path (ChromiumPageControl) and the Firefox extension's in-page script
 * (extension/background.js voxwmPage, run in the same page) must agree. Skipped without Chromium.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChromiumPageControl } from "../src/browser/page.ts";
import {
  type BrowserTab,
  formatPageElement,
  type PageAction,
  type PageElement,
  StaleRefError,
  type TabSource,
} from "../src/browser/types.ts";

const CHROMIUM = [process.env.VOXWM_TEST_CHROMIUM, "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  .filter((p): p is string => Boolean(p))
  .find((p) => existsSync(p));
const PORT = Number(process.env.VOXWM_TEST_CDP_PORT ?? 9302);

const PAGE = `<!doctype html><meta charset="utf-8"><title>refs</title>
<style>body{margin:0} .tall{height:3000px} #box{height:80px;width:300px;overflow:auto;border:1px solid}
#inner{height:600px}</style>
<h1>Test page</h1>
<a href="#one" id="one">Lofi jazz – 3 hours</a>
<button id="play" onclick="out.textContent='played'">Play</button>
<button id="icon" onclick="out.textContent='icon'"></button>
<button id="gone" style="display:none">Hidden one</button>
<form onsubmit="out.textContent='submitted '+q.value; return false">
  <input id="q" name="q" type="search" placeholder="Search" value="jazz">
</form>
<input id="pw" type="password" aria-label="Password" value="hunter2">
<label>Sort <select id="sort" onchange="out.textContent='sorted '+this.value">
  <option value="rel">Relevance</option><option value="new">Newest first</option></select></label>
<textarea id="note" aria-label="Note"></textarea>
<div id="box"><div id="inner">scrollable<br><button id="inbox">Inside</button></div></div>
<p id="out">idle</p>
<div class="tall"></div>
<button id="bottom" onclick="out.textContent='bottom'">Back to top</button>`;

/** The Firefox extension's in-page function, taken from the shipped source. */
function extensionScript(): string {
  const source = readFileSync(join(import.meta.dirname, "../extension/background.js"), "utf8");
  const start = source.indexOf("function voxwmPage(");
  const end = source.indexOf("\n}\n", start);
  return source.slice(start, end + 2);
}

const tabs = (url: string): TabSource =>
  ({
    tabs: async () =>
      [
        {
          browser: "chromium",
          id: 1,
          windowId: 1,
          index: 0,
          title: "refs",
          url,
          active: true,
          windowFocused: true,
        },
      ] satisfies BrowserTab[],
  }) as unknown as TabSource;

const signal = () => new AbortController().signal;

describe.skipIf(!CHROMIUM)("page refs in a real browser", () => {
  let chrome: ChildProcess;
  let server: Server;
  let profile: string;
  let browser: Browser;
  let page: Page;
  let control: ChromiumPageControl;
  const script = extensionScript();

  const ff = (args: object) =>
    page.evaluate(`(${script})(${JSON.stringify(args)})`) as Promise<unknown>;
  const ffView = async (limit = 60) =>
    ((await ff({ op: "elements", limit })) as PageElement[]).map(formatPageElement);
  const text = (selector: string) => page.locator(selector).innerText();

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    profile = mkdtempSync(join(tmpdir(), "voxwm-refs-"));
    chrome = spawn(
      CHROMIUM as string,
      [
        "--headless=new",
        "--no-sandbox",
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    const url = `http://127.0.0.1:${PORT}`;
    for (let i = 0; ; i++) {
      try {
        await fetch(`${url}/json/version`);
        break;
      } catch {
        if (i > 100) throw new Error("test chromium did not start");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    browser = await chromium.connectOverCDP(url);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    page = context.pages()[0] ?? (await context.newPage());
    await page.setViewportSize({ width: 800, height: 600 });
    await page.goto(`http://127.0.0.1:${port}/`);
    control = new ChromiumPageControl(url, tabs(page.url()));
  });

  afterAll(async () => {
    await browser?.close().catch(() => {});
    chrome?.kill();
    server?.close();
    if (profile) rmSync(profile, { recursive: true, force: true });
  });

  const view = () => control.elements("chromium", signal());
  const act = (action: PageAction) => control.act("chromium", action, signal());
  const refOf = async (name: string) => {
    const line = (await view()).find((l) => l.includes(`"${name}"`));
    if (!line) throw new Error(`no element ${name}`);
    return Number(/^\[(\d+)\]/.exec(line)?.[1]);
  };

  it("numbers the visible elements, on-screen first, with field values but no passwords", async () => {
    const lines = await view();
    expect(lines).toEqual([
      '[1] link "Lofi jazz – 3 hours"',
      '[2] button "Play"',
      '[3] searchbox "Search" = "jazz"',
      '[4] textbox "Note"',
      '[5] textbox "Password"',
      '[6] combobox "Sort Relevance Newest first" = "Relevance"',
      '[7] button "Inside"',
      '[8] button "Back to top"',
    ]);
    expect(lines.join("\n")).not.toContain("hunter2");
  });

  it("keeps the numbers stable within a view and across identical views", async () => {
    expect(await view()).toEqual(await view());
    expect(await page.locator("#play").getAttribute("data-voxwm-ref")).toBe("2");
    expect(await page.locator("#gone").getAttribute("data-voxwm-ref")).toBeNull();
  });

  it("honors the limit", async () => {
    expect(await control.elements("chromium", signal(), 3)).toHaveLength(3);
    expect(await page.locator("#sort").getAttribute("data-voxwm-ref")).toBeNull();
  });

  it("clicks, types, selects and scrolls by number", async () => {
    await view();
    await act({ kind: "click", ref: await refOf("Play") });
    expect(await text("#out")).toBe("played");

    await act({ kind: "fill", ref: await refOf("Search"), text: "lofi" });
    expect(await page.locator("#q").inputValue()).toBe("lofi"); // replaced "jazz"
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("q");

    await act({
      kind: "select",
      ref: await refOf("Sort Relevance Newest first"),
      option: "newest",
    });
    expect(await text("#out")).toBe("sorted new");
    await expect(
      act({ kind: "select", ref: await refOf("Sort Relevance Newest first"), option: "oldest" }),
    ).rejects.toThrow(/no option "oldest".*"Relevance"/);
    await expect(act({ kind: "select", ref: await refOf("Play"), option: "x" })).rejects.toThrow(
      /not a select/,
    );
    await expect(act({ kind: "fill", ref: await refOf("Play"), text: "x" })).rejects.toThrow(
      /not a text field/,
    );

    await act({ kind: "scroll", ref: await refOf("Inside"), direction: "down", amount: 2 });
    expect(await page.locator("#box").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await page.evaluate(() => scrollY)).toBe(0);
    await act({ kind: "scroll", ref: await refOf("Play"), direction: "down", amount: 3 });
    expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);

    await act({ kind: "click", ref: await refOf("Back to top") });
    expect(await text("#out")).toBe("bottom");
  });

  it("fails clearly on a stale ref, and re-numbers on the next view", async () => {
    const before = await view();
    const ref = await refOf("Play");
    await page.evaluate(() => document.getElementById("play")?.remove());
    await expect(act({ kind: "click", ref })).rejects.toBeInstanceOf(StaleRefError);
    const after = await view();
    expect(after).toHaveLength(before.length - 1);
    expect(after.some((l) => l.includes('"Play"'))).toBe(false);
    await expect(act({ kind: "click", ref: 99 })).rejects.toThrow(/look at the page again/);
  });

  it("still clicks by text", async () => {
    expect(await control.click("chromium", "the Back to top button", signal())).toBe(true);
    expect(await control.click("chromium", "no such thing", signal())).toBe(false);
  });

  describe("the Firefox extension's script", () => {
    beforeAll(async () => {
      await page.reload();
      await page.evaluate(() => scrollTo(0, 0));
    });

    it("numbers the same elements the same way", async () => {
      const mine = await ffView();
      expect(mine).toEqual(await view());
      expect(mine).toHaveLength(8);
      expect(await ffView(2)).toHaveLength(2);
    });

    it("acts by number, and reports stale refs", async () => {
      await ffView();
      expect(await ff({ op: "act", action: { kind: "click", ref: 2 } })).toEqual({ ok: true });
      expect(await text("#out")).toBe("played");
      expect(await ff({ op: "act", action: { kind: "fill", ref: 3, text: "cats" } })).toEqual({
        ok: true,
      });
      expect(await page.locator("#q").inputValue()).toBe("cats");
      expect(await ff({ op: "act", action: { kind: "select", ref: 6, option: "Newest" } })).toEqual(
        { ok: true },
      );
      expect(await text("#out")).toBe("sorted new");
      expect(
        await ff({ op: "act", action: { kind: "select", ref: 6, option: "zzz" } }),
      ).toMatchObject({ ok: false });
      expect(await ff({ op: "act", action: { kind: "fill", ref: 2, text: "x" } })).toMatchObject({
        ok: false,
      });
      await ff({ op: "act", action: { kind: "scroll", ref: 7, direction: "down", amount: 2 } });
      expect(await page.locator("#box").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      expect(await ff({ op: "act", action: { kind: "focus", ref: 4 } })).toEqual({ ok: true });
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("note");
      await page.evaluate(() => document.getElementById("note")?.remove());
      expect(await ff({ op: "act", action: { kind: "click", ref: 4 } })).toEqual({
        ok: false,
        stale: true,
      });
      expect(await ff({ op: "click", target: "Back to top" })).toBe("Back to top");
    });
    it("deduplicates same-href thumbnail duration links and skips ancestor-hidden controls in parity", async () => {
      await page.setContent(`<!doctype html><body style="margin:0">
        <div style="opacity:0"><button>Watch later</button></div>
        <div style="position:relative">
          <a href="/watch?v=nightcore1" style="display:block;width:320px;height:180px">3:12</a>
          <a href="/watch?v=nightcore1" style="display:block">Nightcore - Rockefeller Street (Official Audio)</a>
          <a href="/watch?v=lofi2" style="display:block;width:320px;height:180px">LIVE</a>
          <a href="/watch?v=lofi2" style="display:block">Lofi Hip Hop Radio - Beats to Relax/Study to</a>
        </div>
      </body>`);
      const cdp = await view();
      const ffLines = await ffView();
      expect(ffLines).toEqual(cdp);
      expect(cdp).toEqual([
        '[1] link "Nightcore - Rockefeller Street (Official Audio)"',
        '[2] link "Lofi Hip Hop Radio - Beats to Relax/Study to"',
      ]);
    });
  });
});
