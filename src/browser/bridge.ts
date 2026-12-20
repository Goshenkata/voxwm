/** The daemon's side of the browser bridge: asks each running browser's host over its socket. */
import { readdir } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import {
  BROWSER_NAMES,
  type BrowserName,
  type BrowserTab,
  type ExtensionChannel,
  type HistoryDirection,
  type TabSource,
} from "./types.ts";

const SOCKET = /^voxwm-browser-(chromium|firefox)(?:-\d+)?\.sock$/;

const Reply = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});
const Tab = z.object({
  id: z.number(),
  windowId: z.number(),
  index: z.number(),
  title: z.string(),
  url: z.string(),
  active: z.boolean(),
  windowFocused: z.boolean(),
});
const Moved = z.object({ count: z.number().int().min(0) });

interface Endpoint {
  readonly browser: BrowserName;
  readonly path: string;
}

function call(path: string, op: string, args: object, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const onAbort = () => socket.destroy(new Error("cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    socket.setTimeout(6_000, () => socket.destroy(new Error("the browser did not answer")));
    socket.once("error", reject);
    socket.once("close", () => signal.removeEventListener("abort", onAbort));
    socket.once("connect", async () => {
      socket.write(`${JSON.stringify({ op, args })}\n`);
      try {
        for await (const line of createInterface({ input: socket })) {
          const reply = Reply.parse(JSON.parse(line));
          if (reply.ok) resolve(reply.result);
          else reject(new Error(reply.error ?? "the browser refused"));
          break;
        }
        reject(new Error("the browser closed the connection"));
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
  });
}

export class NativeTabSource implements TabSource, ExtensionChannel {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  async #endpoints(browser?: BrowserName): Promise<Endpoint[]> {
    const names = await readdir(this.#dir).catch(() => []);
    return names.flatMap((name) => {
      const match = SOCKET.exec(name);
      const found = match?.[1] as BrowserName | undefined;
      if (!found || (browser && found !== browser)) return [];
      return [{ browser: found, path: join(this.#dir, name) }];
    });
  }

  /** Tries each instance of `browser` until one accepts (tab ids belong to one instance). */
  async request(
    browser: BrowserName,
    op: string,
    args: object,
    signal: AbortSignal,
  ): Promise<unknown> {
    const endpoints = await this.#endpoints(browser);
    if (endpoints.length === 0) throw new Error(`${browser} is not connected to voxwm`);
    let lastError: unknown;
    for (const endpoint of endpoints) {
      try {
        return await call(endpoint.path, op, args, signal);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  async #first(browser: BrowserName, op: string, args: object, signal: AbortSignal): Promise<void> {
    await this.request(browser, op, args, signal);
  }

  async connected(signal: AbortSignal): Promise<readonly BrowserName[]> {
    const endpoints = await this.#endpoints();
    const alive = await Promise.all(
      endpoints.map((e) =>
        call(e.path, "tabs", {}, signal).then(
          () => e.browser,
          () => undefined,
        ),
      ),
    );
    return BROWSER_NAMES.filter((name) => alive.includes(name));
  }

  async tabs(signal: AbortSignal): Promise<readonly BrowserTab[]> {
    const endpoints = await this.#endpoints();
    const lists = await Promise.all(
      endpoints.map(async ({ browser, path }) => {
        try {
          const tabs = z.array(Tab).parse(await call(path, "tabs", {}, signal));
          return tabs.map((tab): BrowserTab => ({ ...tab, browser }));
        } catch {
          return []; // a stale socket from a crashed browser
        }
      }),
    );
    return lists.flat();
  }

  activate(tab: BrowserTab, signal: AbortSignal): Promise<void> {
    return this.#first(tab.browser, "activate", { tabId: tab.id }, signal);
  }

  activateNumber(browser: BrowserName, number: number, signal: AbortSignal): Promise<void> {
    return this.#first(browser, "activateNumber", { number }, signal);
  }

  close(tab: BrowserTab, signal: AbortSignal): Promise<void> {
    return this.#first(tab.browser, "close", { tabId: tab.id }, signal);
  }

  open(browser: BrowserName, url: string, newTab: boolean, signal: AbortSignal): Promise<void> {
    return this.#first(browser, "open", { url, newTab }, signal);
  }

  search(browser: BrowserName, query: string, signal: AbortSignal): Promise<void> {
    return this.#first(browser, "search", { query }, signal);
  }

  async history(
    browser: BrowserName,
    direction: HistoryDirection,
    count: number,
    signal: AbortSignal,
  ): Promise<number> {
    try {
      const reply = await this.request(browser, "history", { direction, count }, signal);
      return Moved.parse(reply).count;
    } catch (error) {
      // An extension installed before history support answers "unknown request: history".
      if (error instanceof Error && /unknown request/.test(error.message))
        throw new Error(`the voxwm extension in ${browser} is out of date (voxwm browser install)`);
      throw error;
    }
  }
}

/** When the browser integration is off. */
export const NO_TABS: TabSource = {
  tabs: async () => [],
  connected: async () => [],
  activate: async () => {
    throw new Error("the browser integration is off");
  },
  activateNumber: async () => {
    throw new Error("the browser integration is off");
  },
  close: async () => {
    throw new Error("the browser integration is off");
  },
  open: async () => {
    throw new Error("the browser integration is off");
  },
  search: async () => {
    throw new Error("the browser integration is off");
  },
  history: async () => {
    throw new Error("the browser integration is off");
  },
};
