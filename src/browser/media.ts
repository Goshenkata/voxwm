/**
 * The page's audio and video: what the main media element is doing, and play, pause, seek, mute
 * and next/previous on it. One in-page script does both jobs. Chromium runs it through Playwright;
 * Firefox runs a copy of it from the extension (extension/background.js, `voxwmMedia`), so the
 * two must stay in step: test/media.test.ts runs both against the same page.
 */

import type { Page } from "playwright-core";
import { z } from "zod";
import {
  type BrowserName,
  type ExtensionChannel,
  type MediaControl,
  MediaError,
  type MediaOp,
  type MediaOutcome,
  type MediaState,
  NO_MEDIA_STATE,
} from "./types.ts";

const Reply = z.object({
  found: z.boolean(),
  /** next/previous: whether the page had a media session handler to call. */
  handled: z.boolean().optional(),
  /** A refusal worth reporting as is, such as blocked autoplay. */
  error: z.string().optional(),
  state: z
    .object({
      status: z.enum(["playing", "paused", "ended"]),
      muted: z.boolean(),
      currentTime: z.number(),
      duration: z.number().nullable(),
      autoplayBlocked: z.boolean(),
    })
    .optional(),
});
type Reply = z.infer<typeof Reply>;

export interface PageMediaRequest {
  /** "state" only reads. */
  readonly op: "state" | MediaOp;
  readonly seconds?: number | undefined;
}

/**
 * Runs inside the page, so it must stay self-contained (Playwright and scripting.executeScript
 * both serialize it). Picks the main element: the largest visible video, else one that is playing,
 * else the first audio, else the first element with a source.
 */
export async function pageMedia({ op, seconds }: PageMediaRequest): Promise<unknown> {
  const w = window as unknown as {
    __voxwmMedia?: { handlers: Record<string, unknown>; blocked: boolean };
  };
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

  const area = (el: Element) => {
    const box = el.getBoundingClientRect();
    const width = Math.min(box.right, innerWidth) - Math.max(box.left, 0);
    const height = Math.min(box.bottom, innerHeight) - Math.max(box.top, 0);
    return width > 0 && height > 0 ? width * height : 0;
  };
  const visible = (el: Element) => {
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    }
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0")
      return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };
  const isPreview = (el: Element) =>
    Boolean(el.closest("ytd-video-preview, #inline-preview-player"));
  const media = [...document.querySelectorAll<HTMLMediaElement>("video, audio")].filter(
    (el) =>
      (el.currentSrc || el.srcObject || el.getAttribute("src") || el.querySelector("source")) &&
      !(el.tagName === "VIDEO" && isPreview(el)),
  );
  const videos = media
    .filter((el) => el.tagName === "VIDEO" && visible(el) && area(el) >= 64 * 64)
    .sort((a, b) => area(b) - area(a));
  const el =
    videos[0] ??
    media.find((m) => !m.paused && !m.ended && (m.tagName === "AUDIO" || visible(m))) ??
    media.find((m) => m.tagName === "AUDIO") ??
    media.find((m) => m.tagName === "VIDEO" && visible(m));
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
      muted: el.muted,
      currentTime: el.currentTime,
      duration: Number.isFinite(el.duration) ? el.duration : null,
      autoplayBlocked: memory.blocked || waitingForClick,
    };
  };
  const result = (extra: object = {}) => ({ found: true, ...extra, state: snapshot() });

  const play = async () => {
    try {
      // play() settles once playback starts, which a slow connection can delay: don't wait for it.
      await Promise.race([el.play(), new Promise((resolve) => setTimeout(resolve, 3000))]);
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === "NotAllowedError") {
        memory.blocked = true;
        return result({
          error: "the browser blocked playback until you click on the page (autoplay policy)",
        });
      }
      return result({ error: `the page would not play: ${(error as Error).message ?? name}` });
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

function stateOf(reply: Reply): MediaState {
  if (!reply.found || !reply.state) return NO_MEDIA_STATE;
  const { duration, ...rest } = reply.state;
  return { ...rest, duration: duration ?? undefined };
}

function outcomeOf(op: MediaOp, reply: Reply): MediaOutcome {
  if (reply.error) throw new MediaError(reply.error);
  if (!reply.found) return "no-media";
  if ((op === "next" || op === "previous") && reply.handled === false) return "no-handler";
  return "done";
}

/** Runs the media script in the active tab of `browser` and returns its raw reply. */
export type MediaRunner = (
  browser: BrowserName,
  request: PageMediaRequest,
  signal: AbortSignal,
) => Promise<unknown>;

/** Media control for the browsers `run` can reach. */
export class ScriptedMedia implements MediaControl {
  readonly keys: MediaControl["keys"];
  readonly #browsers: ReadonlySet<BrowserName>;
  readonly #run: MediaRunner;

  constructor(browsers: readonly BrowserName[], run: MediaRunner, keys: MediaControl["keys"]) {
    this.#browsers = new Set(browsers);
    this.#run = run;
    this.keys = keys;
  }

  handles(browser: BrowserName): boolean {
    return this.#browsers.has(browser);
  }

  async state(browser: BrowserName, signal: AbortSignal): Promise<MediaState> {
    return stateOf(Reply.parse(await this.#run(browser, { op: "state" }, signal)));
  }

  async command(
    browser: BrowserName,
    op: MediaOp,
    seconds: number | undefined,
    signal: AbortSignal,
  ): Promise<MediaOutcome> {
    return outcomeOf(op, Reply.parse(await this.#run(browser, { op, seconds }, signal)));
  }
}

/** Chromium: the script runs in the page through Playwright, in the page's own script world. */
export function playwrightRunner(pages: {
  activePage(signal: AbortSignal): Promise<Page | undefined>;
}): MediaRunner {
  return async (_browser, request, signal) => {
    const page = await pages.activePage(signal);
    return page ? page.evaluate(pageMedia, request) : { found: false };
  };
}

/** Firefox: the extension runs its copy of the script in the active tab. */
export function extensionRunner(channel: ExtensionChannel): MediaRunner {
  return (browser, request, signal) =>
    channel.request(browser, "media", request, signal).catch((error) => {
      // An extension installed before media support answers "unknown request: media".
      if (error instanceof Error && /unknown request/.test(error.message))
        throw new Error(`the voxwm extension in ${browser} is out of date (voxwm browser install)`);
      // A page the extension may not script (about: pages) has no media to control.
      if (error instanceof Error && /missing host permission|cannot access/i.test(error.message))
        return { found: false };
      throw error;
    });
}

/** Each browser's media goes to the first control that handles that browser. */
export class RoutedMedia implements MediaControl {
  readonly keys: MediaControl["keys"];
  readonly #controls: readonly MediaControl[];

  constructor(controls: readonly MediaControl[], keys: MediaControl["keys"]) {
    this.#controls = controls;
    this.keys = keys;
  }

  #for(browser: BrowserName): MediaControl | undefined {
    return this.#controls.find((c) => c.handles(browser));
  }

  handles(browser: BrowserName): boolean {
    return this.#for(browser) !== undefined;
  }

  state(browser: BrowserName, signal: AbortSignal): Promise<MediaState> {
    return this.#for(browser)?.state(browser, signal) ?? Promise.resolve(NO_MEDIA_STATE);
  }

  command(
    browser: BrowserName,
    op: MediaOp,
    seconds: number | undefined,
    signal: AbortSignal,
  ): Promise<MediaOutcome> {
    return this.#for(browser)?.command(browser, op, seconds, signal) ?? Promise.resolve("no-media");
  }
}

/** "1:23", or "1:02:03" past an hour. */
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** The planner's view line: "media: playing 1:23 / 4:05"; undefined when there is no media. */
export function mediaLine(state: MediaState): string | undefined {
  if (state.status === "none") return undefined;
  const time =
    state.duration === undefined
      ? state.currentTime > 0
        ? ` ${formatClock(state.currentTime)}`
        : ""
      : ` ${formatClock(state.currentTime)} / ${formatClock(state.duration)}`;
  const flags = [
    state.muted ? "muted" : "",
    state.autoplayBlocked ? "autoplay blocked" : "",
  ].filter(Boolean);
  return `media: ${state.status}${time}${flags.length ? ` (${flags.join(", ")})` : ""}`;
}
