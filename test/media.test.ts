import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Executor, type SafetyPolicy } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import type { Plan, Step } from "../src/actions/schema.ts";
import {
  extensionRunner,
  formatClock,
  mediaLine,
  playwrightRunner,
  RoutedMedia,
  ScriptedMedia,
} from "../src/browser/media.ts";
import { ChromiumPageControl } from "../src/browser/page.ts";
import { dryRunBrowser } from "../src/browser/services.ts";
import {
  type ExtensionChannel,
  type MediaControl,
  MediaError,
  type MediaState,
  NO_MEDIA,
  NO_MEDIA_STATE,
} from "../src/browser/types.ts";
import { BrowserIntegration } from "../src/integrations/browser.ts";
import { fakeApps, fakeBrowser, fakeDesktop, TABS, tab, windowInfo } from "./helpers.ts";

const signal = () => AbortSignal.timeout(10_000);

const state = (partial: Partial<MediaState> = {}): MediaState => ({
  status: "playing",
  muted: false,
  currentTime: 83,
  duration: 245,
  autoplayBlocked: false,
  ...partial,
});

describe("media view line", () => {
  it("formats clocks", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(83.9)).toBe("1:23");
    expect(formatClock(3723)).toBe("1:02:03");
  });

  it.each<[Partial<MediaState>, string | undefined]>([
    [{}, "media: playing 1:23 / 4:05"],
    [{ status: "paused", currentTime: 0 }, "media: paused 0:00 / 4:05"],
    [{ status: "ended", currentTime: 245 }, "media: ended 4:05 / 4:05"],
    [{ muted: true }, "media: playing 1:23 / 4:05 (muted)"],
    [
      { status: "paused", currentTime: 0, muted: true, autoplayBlocked: true },
      "media: paused 0:00 / 4:05 (muted, autoplay blocked)",
    ],
    [{ duration: undefined }, "media: playing 1:23"],
    [{ duration: undefined, currentTime: 0, status: "paused" }, "media: paused"],
    [{ status: "none" }, undefined],
  ])("%j → %s", (partial, line) => expect(mediaLine(state(partial))).toBe(line));
});

describe("ScriptedMedia", () => {
  const keys = NO_MEDIA.keys;
  const control = (reply: unknown) => {
    const requests: unknown[] = [];
    const media = new ScriptedMedia(
      ["chromium"],
      async (_browser, request) => {
        requests.push(request);
        return reply;
      },
      keys,
    );
    return { media, requests };
  };

  it("reads the state of the page's media", async () => {
    const { media, requests } = control({
      found: true,
      state: {
        status: "paused",
        muted: true,
        currentTime: 5,
        duration: null,
        autoplayBlocked: false,
      },
    });
    expect(await media.state("chromium", signal())).toEqual({
      status: "paused",
      muted: true,
      currentTime: 5,
      duration: undefined,
      autoplayBlocked: false,
    });
    expect(requests).toEqual([{ op: "state" }]);
  });

  it("reports no media when the page has none", async () => {
    const { media } = control({ found: false });
    expect(await media.state("chromium", signal())).toEqual(NO_MEDIA_STATE);
    expect(await media.command("chromium", "play", undefined, signal())).toBe("no-media");
  });

  it("separates done, missing handler and refusal", async () => {
    const found = { found: true, state: state() };
    const done = control({ ...found, handled: true });
    expect(await done.media.command("chromium", "next", undefined, signal())).toBe("done");
    expect(done.requests).toEqual([{ op: "next", seconds: undefined }]);
    const unhandled = control({ ...found, handled: false });
    expect(await unhandled.media.command("chromium", "next", undefined, signal())).toBe(
      "no-handler",
    );
    // Only next and previous care about handlers.
    expect(await unhandled.media.command("chromium", "pause", undefined, signal())).toBe("done");
    const blocked = control({ ...found, error: "the browser blocked playback" });
    await expect(blocked.media.command("chromium", "play", undefined, signal())).rejects.toThrow(
      MediaError,
    );
  });

  it("rejects replies it does not understand", async () => {
    const { media } = control({ found: true, state: { status: "exploding" } });
    await expect(media.state("chromium", signal())).rejects.toThrow();
  });

  it("routes each browser to the control that handles it", async () => {
    const chromium = control({ found: false }).media;
    const firefox = new ScriptedMedia(
      ["firefox"],
      async () => ({ found: true, state: state() }),
      keys,
    );
    const routed = new RoutedMedia([chromium, firefox], keys);
    expect(routed.handles("firefox")).toBe(true);
    expect((await routed.state("firefox", signal())).status).toBe("playing");
    expect((await routed.state("chromium", signal())).status).toBe("none");
    expect(new RoutedMedia([], keys).handles("firefox")).toBe(false);
    expect(await new RoutedMedia([], keys).command("firefox", "play", undefined, signal())).toBe(
      "no-media",
    );
  });
});

describe("extensionRunner", () => {
  const run = (error: Error | undefined, reply: unknown = { found: false }) => {
    const calls: unknown[] = [];
    const channel: ExtensionChannel = {
      request: async (browser, op, args) => {
        calls.push([browser, op, args]);
        if (error) throw error;
        return reply;
      },
    };
    return { runner: extensionRunner(channel), calls };
  };

  it("asks the extension's media op", async () => {
    const { runner, calls } = run(undefined, { found: true });
    expect(await runner("firefox", { op: "seek", seconds: -10 }, signal())).toEqual({
      found: true,
    });
    expect(calls).toEqual([["firefox", "media", { op: "seek", seconds: -10 }]]);
  });

  it("explains an extension that predates media support", async () => {
    const { runner } = run(new Error("unknown request: media"));
    await expect(runner("firefox", { op: "state" }, signal())).rejects.toThrow(/out of date/);
  });

  it("treats a page the extension may not script as having no media", async () => {
    const { runner } = run(new Error("Missing host permission for the tab"));
    expect(await runner("firefox", { op: "state" }, signal())).toEqual({ found: false });
  });

  it("passes other failures on", async () => {
    const { runner } = run(new Error("firefox is not connected to voxwm"));
    await expect(runner("firefox", { op: "state" }, signal())).rejects.toThrow(/not connected/);
  });
});

describe("extension background media op", () => {
  const source = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");

  function load(executeScript: (details: { func: { name: string }; args: unknown[] }) => unknown) {
    let onMessage: ((msg: unknown) => Promise<void> | void) | undefined;
    const sent: unknown[] = [];
    const browser = {
      runtime: {
        connectNative: () => ({
          onMessage: {
            addListener: (fn: typeof onMessage) => {
              onMessage = fn;
            },
          },
          onDisconnect: { addListener: () => {} },
          postMessage: (msg: unknown) => sent.push(msg),
        }),
        onStartup: { addListener: () => {} },
        onInstalled: { addListener: () => {} },
      },
      windows: { getLastFocused: async () => ({ id: 1 }) },
      tabs: { query: async () => [{ id: 9, windowId: 1 }] },
      scripting: { executeScript: async (details: never) => [{ result: executeScript(details) }] },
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
    return async (op: string, args: object) => {
      await onMessage?.({ id: 1, op, args });
      return sent.at(-1);
    };
  }

  it("runs the media script in the active tab and returns its result", async () => {
    const seen: { name: string; args: unknown[] }[] = [];
    const request = load((details) => {
      seen.push({ name: details.func.name, args: details.args });
      return { found: false };
    });
    expect(await request("media", { op: "seek", seconds: 30 })).toEqual({
      id: 1,
      ok: true,
      result: { found: false },
    });
    expect(seen).toEqual([{ name: "voxwmMedia", args: [{ op: "seek", seconds: 30 }] }]);
  });

  it("still runs the element script for the existing page ops", async () => {
    const seen: string[] = [];
    const request = load((details) => void seen.push(details.func.name));
    await request("pageElements", { limit: 5 });
    expect(seen).toEqual(["voxwmPage"]);
  });
});

describe("media in the planner's view", () => {
  const firefox = windowInfo({
    id: 10,
    app: "firefox",
    title: "Lo-fi beats - YouTube — Mozilla Firefox",
    focused: true,
  });
  const describeWith = async (media: Partial<MediaControl>, focused = true) => {
    const { browser } = fakeBrowser(
      [
        tab({
          id: 3,
          index: 0,
          title: "Lo-fi beats - YouTube",
          url: "https://www.youtube.com/watch?v=1",
          active: true,
        }),
      ],
      {},
      ["firefox"],
      {},
      media,
    );
    return new BrowserIntegration(browser).describe({
      windows: [firefox],
      focused: focused ? firefox : undefined,
      signal: signal(),
    });
  };

  it("adds one line under the focused browser window", async () => {
    const lines = await describeWith({ handles: () => true, state: async () => state() });
    expect(lines.get(10)).toEqual([
      "tab 1: Lo-fi beats - YouTube (youtube.com) [current]",
      "media: playing 1:23 / 4:05",
    ]);
  });

  it("says nothing without media, when the page can't be read, or when not focused", async () => {
    const tabLine = ["tab 1: Lo-fi beats - YouTube (youtube.com) [current]"];
    expect((await describeWith({ handles: () => true })).get(10)).toEqual(tabLine);
    expect(
      (
        await describeWith({
          handles: () => true,
          state: async () => {
            throw new Error("no page");
          },
        })
      ).get(10),
    ).toEqual(tabLine);
    expect(
      (await describeWith({ handles: () => true, state: async () => state() }, false)).get(10),
    ).toEqual(tabLine);
  });
});

describe("dry run", () => {
  it("reads media for real but only logs commands", async () => {
    const commands: string[] = [];
    const { browser } = fakeBrowser(
      TABS,
      {},
      ["firefox"],
      {},
      {
        handles: () => true,
        state: async () => state(),
        command: async (_b, op) => {
          commands.push(op);
          return "done";
        },
      },
    );
    const logged: string[] = [];
    const dry = dryRunBrowser(browser, (line) => logged.push(line));
    expect((await dry.media.state("firefox", signal())).status).toBe("playing");
    expect(await dry.media.command("firefox", "seek", -30, signal())).toBe("done");
    expect(await dry.media.command("firefox", "pause", undefined, signal())).toBe("done");
    expect(logged).toEqual(["media: firefox seek -30s", "media: firefox pause"]);
    expect(commands).toEqual([]);
  });
});

describe("media action", () => {
  const policy: SafetyPolicy = { confirm: "risky", terminals: ["kitty"] };

  function setup(
    options: { focusedApp?: string; media?: Partial<MediaControl>; onKey?: () => void } = {},
  ) {
    const { desktop, calls } = fakeDesktop([
      windowInfo({ id: 5, app: options.focusedApp ?? "firefox", focused: true }),
    ]);
    const press = desktop.keyboard.press.bind(desktop.keyboard);
    desktop.keyboard.press = async (combos, signal) => {
      await press(combos, signal);
      options.onKey?.();
    };
    const mediaCalls: string[] = [];
    const { browser } = fakeBrowser(
      TABS,
      {},
      ["firefox"],
      {},
      {
        handles: (b) => b === "firefox",
        command: async (_b, op, seconds) => {
          mediaCalls.push(`${op}${seconds === undefined ? "" : ` ${seconds}`}`);
          return "done";
        },
        ...options.media,
      },
    );
    const executor = new Executor({
      desktop,
      apps: fakeApps().apps,
      locator: { locate: async () => undefined },
      browser,
      handlers: actionHandlers,
      policy,
      confirm: async () => true,
      notify: () => {},
      launchWaitMs: 0,
    });
    const run = (...steps: Step[]) => {
      const plan: Plan = { steps, origin: "planner", request: "test" };
      return executor.execute(plan, new AbortController().signal);
    };
    return { run, calls, mediaCalls, executor };
  }

  const media = (op: Extract<Step, { action: "media" }>["op"], seconds?: number): Step => ({
    action: "media",
    op,
    ...(seconds === undefined ? {} : { seconds }),
  });

  it("acts on the focused browser's media element without pressing keys", async () => {
    const { run, calls, mediaCalls } = setup();
    await run(media("play"), media("seek", -30), media("mute"));
    expect(mediaCalls).toEqual(["play", "seek -30", "mute"]);
    expect(calls).toEqual([]);
  });

  it("describes itself on the bar", () => {
    const { executor } = setup();
    expect(executor.describe(media("pause"))).toBe("pause");
    expect(executor.describe(media("seek", 30))).toBe("seek +30 s");
    expect(executor.describe(media("seek", -10))).toBe("seek -10 s");
  });

  it("presses the system media keys when no browser is focused", async () => {
    const { run, calls, mediaCalls } = setup({ focusedApp: "kitty" });
    await run(
      media("play"),
      media("pause"),
      media("toggle"),
      media("next"),
      media("previous"),
      media("mute"),
      media("unmute"),
    );
    expect(mediaCalls).toEqual([]);
    expect(calls).toEqual([
      "key: XF86AudioPlay",
      "key: XF86AudioPause",
      "key: XF86AudioPlay",
      "key: XF86AudioNext",
      "key: XF86AudioPrev",
      "key: XF86AudioMute",
      "key: XF86AudioMute",
    ]);
  });

  it("falls back to the system keys when the page has no media", async () => {
    const { run, calls } = setup({ media: { command: async () => "no-media" } });
    await run(media("pause"));
    expect(calls).toEqual(["key: XF86AudioPause"]);
  });

  it("falls back to the system keys when the page can't be reached", async () => {
    const { run, calls } = setup({
      media: {
        command: async () => {
          throw new Error("firefox is not connected to voxwm");
        },
      },
    });
    await run(media("next"));
    expect(calls).toEqual(["key: XF86AudioNext"]);
  });

  it("uses the player's own keys for next and previous without a media session handler", async () => {
    const { run, calls } = setup({ media: { command: async () => "no-handler" } });
    await run(media("next"), media("previous"));
    expect(calls).toEqual(["key: shift+n", "key: shift+p"]);
  });

  it("presses the player's play key when the browser blocks play(), and checks it plays", async () => {
    let status: "paused" | "playing" = "paused";
    const blocked = {
      command: async () => {
        throw new MediaError("the browser blocked playback until you click on the page");
      },
    };
    const works = setup({
      media: { ...blocked, state: async () => ({ ...NO_MEDIA_STATE, status }) },
      onKey: () => {
        status = "playing";
      },
    });
    await works.run(media("play"));
    expect(works.calls).toEqual(["key: k"]);

    const stuck = setup({
      media: { ...blocked, state: async () => ({ ...NO_MEDIA_STATE, status: "paused" }) },
    });
    await expect(stuck.run(media("play"))).rejects.toThrow(/blocked playback/);
    expect(stuck.calls).toEqual(["key: k"]);
  });

  it("resumes a video that unmuting paused", async () => {
    const states: ("playing" | "paused")[] = ["playing", "paused", "playing"];
    const { run, calls } = setup({
      media: {
        command: async () => "done",
        state: async () => ({ ...NO_MEDIA_STATE, status: states.shift() ?? "playing" }),
      },
    });
    await run(media("unmute"));
    expect(calls).toEqual(["key: k"]);
  });

  it("needs a distance to seek, and media to seek in", async () => {
    const { run } = setup();
    await expect(run(media("seek"))).rejects.toThrow(/number of seconds/);
    const none = setup({ media: { command: async () => "no-media" } });
    await expect(none.run(media("seek", 10))).rejects.toThrow(/nothing|no video/);
    const unfocused = setup({ focusedApp: "kitty" });
    await expect(unfocused.run(media("seek", 10))).rejects.toThrow(/no video or audio/);
  });
});

// A real Chromium over CDP, with a local page holding a <video>.

/** Five seconds of silence as a 8 kHz mono WAV, which a <video> element plays like a movie. */
function silentWav(seconds: number): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * seconds, 128);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const PAGES: Record<string, string> = {
  "/muted": `<video id=v muted loop src="/silence.wav" width=320 height=180></video>`,
  "/loud": `<video id=v src="/silence.wav" width=320 height=180></video>`,
  "/none": `<p>no media here</p>`,
  "/tiny": `<video id=v src="/silence.wav" width=8 height=8 muted></video>`,
  "/biggest": `<video id=small muted src="/silence.wav" width=100 height=100></video>
    <video id=big muted src="/silence.wav" width=400 height=300></video>`,
  "/audio": `<audio id=a muted src="/silence.wav"></audio>`,
  "/autoplay": `<video id=v autoplay src="/silence.wav" width=320 height=180></video>`,
  "/preview": `<ytd-video-preview><div id="inline-preview-player"><video id=v muted autoplay src="/silence.wav" width=360 height=200></video></div></ytd-video-preview>`,
  "/hidden-video": `<div style="opacity:0"><video id=v muted autoplay src="/silence.wav" width=360 height=200></video></div>`,
};

const chromiumPath = ["chromium", "chromium-browser", "google-chrome-stable"]
  .map((name) => spawnSync("which", [name], { encoding: "utf8" }).stdout.trim())
  .find(Boolean);

describe.skipIf(!chromiumPath)("media in a real Chromium", () => {
  const PORT = 9301;
  let server: Server;
  let origin = "";
  let process_: ChildProcess;
  let profile = "";
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const path = request.url ?? "/";
      if (path === "/silence.wav") {
        // With byte ranges, or the browser won't let the media seek.
        const wav = silentWav(5);
        const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? "");
        const from = range ? Number(range[1]) : 0;
        const to = range?.[2] ? Number(range[2]) : wav.length - 1;
        response
          .writeHead(range ? 206 : 200, {
            "content-type": "audio/wav",
            "accept-ranges": "bytes",
            "content-length": to - from + 1,
            ...(range ? { "content-range": `bytes ${from}-${to}/${wav.length}` } : {}),
          })
          .end(wav.subarray(from, to + 1));
        return;
      }
      response
        .writeHead(PAGES[path] ? 200 : 404, { "content-type": "text/html" })
        .end(`<!doctype html><title>${path}</title><body style="margin:0">${PAGES[path] ?? ""}`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    profile = await mkdtemp(join(tmpdir(), "voxwm-media-"));
    process_ = spawn(
      chromiumPath ?? "chromium",
      [
        "--headless=new",
        `--remote-debugging-port=${PORT}`,
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-sandbox",
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    for (let attempt = 0; attempt < 50 && !browser; attempt++) {
      browser = await chromium
        .connectOverCDP(`http://127.0.0.1:${PORT}`, { timeout: 1_000 })
        .catch(() => undefined as never);
      if (!browser) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    page = await (browser.contexts()[0] ?? (await browser.newContext())).newPage();
  }, 30_000);

  afterAll(async () => {
    await page?.close().catch(() => {});
    await browser?.close().catch(() => {});
    const exited = new Promise((resolve) => process_?.once("exit", resolve));
    process_?.kill();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3_000))]);
    server?.close();
    if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  });

  const open = async (path: string) => {
    await page.goto(`${origin}${path}`);
    await page.waitForFunction(() => {
      const el = document.querySelector("video, audio") as HTMLMediaElement | null;
      return !el || el.readyState >= 3;
    });
  };
  const control = () =>
    new ScriptedMedia(
      ["chromium"],
      playwrightRunner({ activePage: async () => page }),
      NO_MEDIA.keys,
    );
  const status = async () => (await control().state("chromium", signal())).status;

  it("reports none on a page without media", async () => {
    await open("/none");
    expect(await control().state("chromium", signal())).toEqual(NO_MEDIA_STATE);
    expect(await control().command("chromium", "play", undefined, signal())).toBe("no-media");
  });

  it("plays, pauses, toggles and reports time and duration", async () => {
    await open("/muted");
    const media = control();
    expect(await status()).toBe("paused");
    expect(await media.command("chromium", "play", undefined, signal())).toBe("done");
    expect(await status()).toBe("playing");
    await media.command("chromium", "pause", undefined, signal());
    const paused = await media.state("chromium", signal());
    expect(paused).toMatchObject({ status: "paused", muted: true, autoplayBlocked: false });
    expect(paused.duration).toBeCloseTo(5, 0);
    await media.command("chromium", "toggle", undefined, signal());
    expect(await status()).toBe("playing");
    await media.command("chromium", "toggle", undefined, signal());
    expect(await status()).toBe("paused");
  });

  it("seeks relative to the current time and stays inside the media", async () => {
    await open("/muted");
    const media = control();
    const at = async () => (await media.state("chromium", signal())).currentTime;
    await media.command("chromium", "seek", 3, signal());
    expect(await at()).toBeCloseTo(3, 0);
    await media.command("chromium", "seek", -1, signal());
    expect(await at()).toBeCloseTo(2, 0);
    await media.command("chromium", "seek", -60, signal());
    expect(await at()).toBe(0);
    await media.command("chromium", "seek", 60, signal());
    expect(await at()).toBeCloseTo(5, 0);
  });

  it("mutes and unmutes", async () => {
    await open("/loud");
    const media = control();
    await media.command("chromium", "mute", undefined, signal());
    expect((await media.state("chromium", signal())).muted).toBe(true);
    await media.command("chromium", "unmute", undefined, signal());
    expect((await media.state("chromium", signal())).muted).toBe(false);
  });

  it("reports ended", async () => {
    await open("/muted");
    await page.evaluate(() => {
      const v = document.querySelector("video") as HTMLVideoElement;
      v.loop = false;
    });
    const media = control();
    await media.command("chromium", "play", undefined, signal());
    await media.command("chromium", "seek", 60, signal());
    await page.waitForFunction(() => (document.querySelector("video") as HTMLVideoElement).ended);
    expect(await status()).toBe("ended");
  });

  it("reports a play() the autoplay policy blocks, as an error", async () => {
    await open("/loud");
    // Playwright's own evaluate counts as a click, so make the page refuse the way a real one does.
    await page.evaluate(() => {
      HTMLMediaElement.prototype.play = () =>
        Promise.reject(new DOMException("play() failed", "NotAllowedError"));
    });
    const media = control();
    await expect(media.command("chromium", "play", undefined, signal())).rejects.toThrow(
      /blocked playback/,
    );
    expect((await media.state("chromium", signal())).autoplayBlocked).toBe(true);
  });

  it("picks the largest visible video, ignoring tiny and source-less ones", async () => {
    await open("/biggest");
    await control().command("chromium", "play", undefined, signal());
    const playing = await page.evaluate(() =>
      [...document.querySelectorAll("video")].map((v) => `${v.id}:${!v.paused}`),
    );
    expect(playing).toEqual(["small:false", "big:true"]);
    await open("/tiny");
    expect(await status()).toBe("paused"); // no larger video, so the only element with a source
  });

  it("falls back to audio elements", async () => {
    await open("/audio");
    await control().command("chromium", "play", undefined, signal());
    expect(await status()).toBe("playing");
  });

  it("calls the media session handlers it saw being set, else reports none", async () => {
    await open("/muted");
    const media = control();
    expect(await media.command("chromium", "next", undefined, signal())).toBe("no-handler");
    // The first call installed the hook; handlers set from now on are remembered.
    await page.evaluate(() => {
      navigator.mediaSession.setActionHandler("nexttrack", () => {
        (window as unknown as { skipped: number }).skipped = 1;
      });
    });
    expect(await media.command("chromium", "next", undefined, signal())).toBe("done");
    expect(await page.evaluate(() => (window as unknown as { skipped?: number }).skipped)).toBe(1);
    expect(await media.command("chromium", "previous", undefined, signal())).toBe("no-handler");
  });

  it("is what ChromiumPageControl's active page gives the media control", async () => {
    await open("/muted");
    const url = page.url();
    const pages = new ChromiumPageControl(`http://127.0.0.1:${PORT}`, {
      tabs: async () => [
        { ...tab({ id: 1, title: "/muted", url, active: true }), browser: "chromium" },
      ],
    } as never);
    const media = new ScriptedMedia(["chromium"], playwrightRunner(pages), NO_MEDIA.keys);
    await media.command("chromium", "play", undefined, signal());
    expect(await status()).toBe("playing");
  });

  it("gives the same answers as the extension's copy of the script", async () => {
    const source = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
    const start = source.indexOf("async function voxwmMedia");
    const end = source.indexOf("\n}\n", start) + 2;
    const extensionScript = source.slice(start, end);
    const steps = [
      { op: "state" },
      { op: "play" },
      { op: "pause" },
      { op: "seek", seconds: 2 },
      { op: "seek", seconds: -30 },
      { op: "mute" },
      { op: "unmute" },
      { op: "next" },
      { op: "toggle" },
      { op: "seek" },
    ];
    const results = async (run: (request: object) => Promise<unknown>) => {
      const out: unknown[] = [];
      for (const path of ["/muted", "/loud", "/none", "/biggest", "/preview", "/hidden-video"]) {
        await open(path);
        for (const step of steps) {
          const reply = (await run(step)) as { state?: { currentTime: number } };
          if (reply.state) reply.state.currentTime = Math.round(reply.state.currentTime);
          out.push(reply);
        }
      }
      return out;
    };
    const run = playwrightRunner({ activePage: async () => page });
    const viaPlaywright = await results((request) => run("chromium", request as never, signal()));
    const viaExtension = await results((request) =>
      page.evaluate(`(${extensionScript})(${JSON.stringify(request)})`),
    );
    expect(viaExtension).toEqual(viaPlaywright);
    expect(viaPlaywright.length).toBe(60);
  });

  it("ignores YouTube inline hover previews and ancestor-hidden videos", async () => {
    await open("/preview");
    expect(await status()).toBe("none");
    await open("/hidden-video");
    expect(await status()).toBe("none");
  });

  it("sees autoplay that is waiting for a click", async () => {
    await open("/autoplay");
    await page.evaluate(() =>
      Object.defineProperty(navigator, "userActivation", { value: { hasBeenActive: false } }),
    );
    expect(await control().state("chromium", signal())).toMatchObject({
      status: "paused",
      autoplayBlocked: true,
    });
  });
});
