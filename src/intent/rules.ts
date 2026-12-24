/**
 * The fast path: fixed phrases that map straight to steps, with no model involved. Each rule is a
 * pattern and a builder; a builder may return undefined to pass the utterance on (e.g. "open foo"
 * when no app is called foo), so the planner gets a chance.
 */
import { formatCombo, parseComboSequence } from "../actions/keys.ts";
import type { Plan, Step, WindowOp } from "../actions/schema.ts";
import type { CliToolFact } from "../apps/system.ts";
import {
  type BrowserName,
  MAX_HISTORY_STEPS,
  MAX_SEEK_SECONDS,
  type MediaOp,
} from "../browser/types.ts";
import type { Direction } from "../core/types.ts";
import type { WindowInfo } from "../desktop/types.ts";
import type { CommandHistory } from "../integrations/history.ts";
import { cleanFileQuery } from "../integrations/vscode.ts";
import { normalizeText, parseNumber } from "./normalize.ts";
import { SHORTCUTS } from "./shortcuts.ts";
import type { ControlCommand, Intent, ResolveContext, Resolver, Utterance } from "./types.ts";
import { findAppWindow, hasWindowQualifier, parseWindowQuery } from "./windows.ts";

type Build = (
  match: RegExpExecArray,
  utterance: Utterance,
  context: ResolveContext,
) => Intent | undefined | Promise<Intent | undefined>;

export interface Rule {
  readonly id: string;
  readonly pattern: RegExp;
  readonly build: Build;
}

const plan = (utterance: Utterance, ...steps: Step[]): Intent => ({
  kind: "plan",
  plan: { steps, origin: "rule", request: utterance.raw },
});

const control = (command: ControlCommand): Intent => ({ kind: "control", command });

/**
 * A spoken workspace: a number, or the name of a workspace that exists. An unknown name is more
 * likely a mishearing than a request to create a workspace, so it goes to the planner instead.
 */
async function existingWorkspace(
  word: string,
  ctx: ResolveContext,
): Promise<number | string | undefined> {
  const number = parseNumber(word);
  if (number !== undefined) return number;
  const { workspaces } = await ctx.snapshot();
  return workspaces.find((w) => w.name.toLowerCase() === word.toLowerCase())?.name;
}

/** Words that mean the focused window rather than a named one. */
const FOCUSED =
  /^(?:it|this|that|me|(?:the |this |that )?(?:window|app|application|one|thing)|this one|that one)$/;

/**
 * The window a phrase names: `{}` for the focused one, `{ window: app }` for a named open window,
 * or undefined when nothing matches (so the utterance passes on to the planner).
 */
async function windowTarget(
  words: string | undefined,
  ctx: ResolveContext,
  { programsInside = true }: { programsInside?: boolean } = {},
): Promise<{ window?: string } | undefined> {
  if (words === undefined || FOCUSED.test(words)) return {};
  const match = findAppWindow(words, (await ctx.snapshot()).windows, ctx.apps, {
    preferFocused: true,
  });
  if (!match) return undefined;
  // A terminal's title is the program running in it: "quit vim" means vim, not the terminal.
  if (!programsInside && isTerminal(match, ctx) && !names(words, match, ctx)) return undefined;
  if (hasWindowQualifier(words)) return { window: words.trim() };
  return match.focused ? {} : { window: match.app || match.title };
}

function isTerminal(window: WindowInfo, ctx: ResolveContext): boolean {
  return ctx.apps.windowNames("terminal").includes(window.app.toLowerCase());
}

/** Whether the words name the window's app itself ("kitty", "the terminal"), not its title. */
function names(words: string, window: WindowInfo, ctx: ResolveContext): boolean {
  const app = window.app.toLowerCase();
  const said = parseWindowQuery(words).base;
  if (!said) return true;
  return said === app || ctx.apps.windowNames(said).includes(app);
}

/** Whether some open tab matches a description (fuzzy, then embeddings). */
async function hasTab(words: string, ctx: ResolveContext, strict = false): Promise<boolean> {
  const tabs = await ctx.browser.tabs.tabs(ctx.signal);
  const matcher = strict ? ctx.browser.strictMatcher : ctx.browser.matcher;
  return tabs.length > 0 && (await matcher.find(words, tabs, ctx.signal)) !== undefined;
}

/** Whether some open agent session matches a description (fuzzy, then embeddings). */
async function hasSession(
  query: string,
  app: string | undefined,
  ctx: ResolveContext,
): Promise<boolean> {
  const { windows } = await ctx.snapshot();
  return (await ctx.sessions.find({ query, app }, { windows, signal: ctx.signal })) !== undefined;
}

const ORDINALS: Readonly<Record<string, number>> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  last: 9,
};

/** Built-in spoken website names → URLs (overridable via `browser.sites` in config.yaml). */
export const DEFAULT_SITES: Readonly<Record<string, string>> = {
  instagram: "https://www.instagram.com",
  youtube: "https://www.youtube.com",
  github: "https://github.com",
  gmail: "https://mail.google.com",
  google: "https://www.google.com",
  reddit: "https://www.reddit.com",
  wikipedia: "https://en.wikipedia.org",
  twitter: "https://x.com",
  facebook: "https://www.facebook.com",
  linkedin: "https://www.linkedin.com",
  netflix: "https://www.netflix.com",
  twitch: "https://www.twitch.tv",
  chatgpt: "https://chatgpt.com",
  amazon: "https://www.amazon.com",
  "hacker news": "https://news.ycombinator.com",
  "arch wiki": "https://wiki.archlinux.org",
  "stack overflow": "https://stackoverflow.com",
  stackoverflow: "https://stackoverflow.com",
};

/** Looks up a spoken site name ("instagram", "the arch wiki") in configured + default sites. */
function knownSite(
  phrase: string,
  ctx: ResolveContext,
  explicitNewTab: boolean,
): string | undefined {
  const name = phrase
    .trim()
    .toLowerCase()
    .replace(/^(?:the |my )/, "")
    .replace(/\s+(?:site|website|page)$/, "")
    .trim();
  if (!name) return undefined;
  // Let installed desktop apps win on "open <app>" unless the user explicitly asked for a new tab.
  if (!explicitNewTab && ctx.apps.find(name)) return undefined;
  const custom = ctx.sites;
  if (custom) {
    for (const [k, v] of Object.entries(custom)) {
      if (k.trim().toLowerCase() === name) return v;
    }
  }
  return DEFAULT_SITES[name];
}

/** A web address in what was said: "github.com/x" as written, or "github dot com" spoken. */
export function spokenAddress(utterance: Utterance): string | undefined {
  const written = /\b((?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s]*)?)/i.exec(utterance.raw)?.[1];
  if (written) return written.replace(/[.,;!?]+$/, "");
  const spoken =
    /\b((?:[a-z0-9-]+ dot )+(?:com|org|net|io|dev|ai|app|co|uk|de|bg|eu|gov|edu))\b/.exec(
      utterance.text,
    )?.[1];
  return spoken?.replace(/ dot /g, ".");
}

/** "2 pages", "two times", "by 3 steps", "a page", "twice" after "go back". */
const HISTORY_COUNT = "(?: (?:by )?(\\w+) (?:pages?|times|steps?)| (once|twice|thrice))?";
/** "in history", "in the browser", "in firefox", "in chrome's history". */
const HISTORY_WHERE =
  "(?: (?:in|on) (?:the |my |this )?(history|browser|web browser|tab|firefox|chromium|google chrome|chrome)(?:'s)?(?: history)?)?";
const HISTORY_DIRECTION = "(back|backwards?|forwards?)";

const COUNT_WORDS: Readonly<Record<string, number>> = { a: 1, an: 1, once: 1, twice: 2, thrice: 3 };
const HISTORY_BROWSERS: Readonly<Record<string, BrowserName>> = {
  firefox: "firefox",
  chromium: "chromium",
  chrome: "chromium",
  "google chrome": "chromium",
};

/**
 * "go back 2 pages in firefox" → a history step. A count voxwm can't do ("go back 50 pages") goes
 * to the planner. Naming a browser, or history, sends it to the browser even when another window
 * is in front; otherwise the step acts on the focused window.
 */
function historyStep(
  u: Utterance,
  direction: string,
  countWord: string | undefined,
  where: string | undefined,
): Intent | undefined {
  const count = countWord === undefined ? 1 : (COUNT_WORDS[countWord] ?? parseNumber(countWord));
  if (count === undefined || count < 1 || count > MAX_HISTORY_STEPS) return undefined;
  const browser = where === undefined ? undefined : (HISTORY_BROWSERS[where] ?? "any");
  return plan(u, {
    action: "history",
    direction: direction.startsWith("back") ? "back" : "forward",
    ...(count > 1 ? { count } : {}),
    ...(browser ? { browser } : {}),
  });
}

const MEDIA_THING =
  "(?:the |this |that |my )?(?:video|music|song|track|audio|media|playback|podcast)";
const TENS: Readonly<Record<string, number>> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  ninety: 90,
};

/** "30", "thirty", "a" → a number of units; undefined for anything else. */
function spokenAmount(word: string): number | undefined {
  if (/^\d{1,3}$/.test(word)) return Number(word);
  if (word === "a" || word === "an") return 1;
  return TENS[word] ?? parseNumber(word);
}

/** "skip ahead 30 seconds", "rewind a minute" → a seek step; undefined when the number is unclear. */
function seekStep(u: Utterance, back: boolean, amount: string, unit: string): Intent | undefined {
  const count = spokenAmount(amount);
  if (count === undefined || count < 1) return undefined;
  const seconds = count * (unit.startsWith("min") ? 60 : 1);
  if (seconds > MAX_SEEK_SECONDS) return undefined;
  return plan(u, { action: "media", op: "seek", seconds: back ? -seconds : seconds });
}

const mediaStep = (u: Utterance, op: MediaOp) => plan(u, { action: "media", op });
const SEEK_AMOUNT = "(\\w+) (seconds?|secs?|minutes?|mins?)";

/**
 * Playback keywords, only as whole phrases: "play" alone or with "the video" is a media step, while
 * "play some jazz" names something to find and goes to the planner.
 */
const MEDIA_RULES: readonly Rule[] = [
  {
    id: "media:play",
    pattern: new RegExp(`^(?:play|resume|unpause|keep playing)(?: (?:it|${MEDIA_THING}))?$`),
    build: (_m, u) => mediaStep(u, "play"),
  },
  {
    id: "media:pause",
    pattern: new RegExp(`^pause(?: (?:it|${MEDIA_THING}))?$|^stop (?:playing|${MEDIA_THING})$`),
    build: (_m, u) => mediaStep(u, "pause"),
  },
  {
    id: "media:next",
    pattern: new RegExp(
      `^(?:play |go to |skip to )?(?:the )?next (?:video|track|song|episode)$|^skip(?: ${MEDIA_THING})?$`,
    ),
    build: (_m, u) => mediaStep(u, "next"),
  },
  {
    id: "media:previous",
    pattern: /^(?:play |go to |skip to )?(?:the )?(?:previous|last) (?:video|track|song|episode)$/,
    build: (_m, u) => mediaStep(u, "previous"),
  },
  {
    id: "media:seek-forward",
    pattern: new RegExp(
      `^(?:skip|seek|jump|fast forward|forward|go)(?: (?:ahead|forward|on))?(?: by)? ${SEEK_AMOUNT}$`,
    ),
    build: (m, u) => seekStep(u, false, m[1] ?? "", m[2] ?? ""),
  },
  {
    id: "media:seek-back",
    pattern: new RegExp(
      `^(?:rewind|back|(?:skip|seek|jump|go|move) (?:back|backwards?))(?: by)? ${SEEK_AMOUNT}$`,
    ),
    build: (m, u) => seekStep(u, true, m[1] ?? "", m[2] ?? ""),
  },
  {
    id: "media:mute",
    pattern: new RegExp(`^mute(?: (?:it|${MEDIA_THING}|the sound|the volume))?$`),
    build: (_m, u) => mediaStep(u, "mute"),
  },
  {
    id: "media:unmute",
    pattern: new RegExp(`^unmute(?: (?:it|${MEDIA_THING}|the sound|the volume))?$`),
    build: (_m, u) => mediaStep(u, "unmute"),
  },
];

/** Single keyboard keys people sometimes say with "click" or "type" ("click enter", "type enter"). */
const SPOKEN_KEYS: Readonly<Record<string, string>> = {
  enter: "Return",
  return: "Return",
  escape: "Escape",
  esc: "Escape",
  backspace: "BackSpace",
  tab: "Tab",
  spacebar: "space",
};

function spokenKeyCombo(phrase: string, requireKeyWord: boolean): string | undefined {
  const m = /^(?:the )?(enter|return|escape|esc|backspace|tab|spacebar)( key)?$/i.exec(
    phrase.trim(),
  );
  if (!m?.[1]) return undefined;
  if (requireKeyWord && !m[2]) return undefined;
  return SPOKEN_KEYS[m[1].toLowerCase()];
}

const BROWSER_RULES: readonly Rule[] = [
  {
    id: "history",
    pattern: new RegExp(
      `^(?:(?:go|navigate) )?${HISTORY_DIRECTION}${HISTORY_COUNT}${HISTORY_WHERE}$`,
    ),
    build: (m, u) => historyStep(u, m[1] ?? "", m[2] ?? m[3], m[4]),
  },
  {
    id: "history:count-first",
    pattern: new RegExp(
      `^(?:go|navigate) (\\w+) (?:pages?|steps?) ${HISTORY_DIRECTION}${HISTORY_WHERE}$`,
    ),
    build: (m, u) => historyStep(u, m[2] ?? "", m[1], m[3]),
  },
  {
    id: "tab-number",
    pattern:
      /^(?:go to |switch to |open |show )?(?:the )?(?:tab (?:number )?(\w+)|(first|second|third|fourth|fifth|sixth|seventh|eighth|last) tab)$/,
    build: (m, u) => {
      const number = m[1] ? parseNumber(m[1]) : ORDINALS[m[2] ?? ""];
      return number && number >= 1 && number <= 9
        ? plan(u, { action: "switch_tab", number })
        : undefined;
    },
  },
  {
    id: "tab-switch",
    pattern:
      /^(?:go to|switch to|open|show|find|bring up)(?: the| my)? (.+?) tab$|^(?:go to |switch to )?tab (.+)$/,
    build: async (m, u, ctx) => {
      const words = m[1] ?? m[2] ?? "";
      // "open instagram in a new tab" / "open a new tab" is never switching to an existing tab.
      if (/(?:^|\s)(?:in )?(?:a |the )?new$/.test(words)) return undefined;
      return (await hasTab(words, ctx)) ? plan(u, { action: "switch_tab", tab: words }) : undefined;
    },
  },
  {
    id: "tab-close-all",
    pattern: /^close all(?: of)?(?: my| the)?(?: (firefox|chromium))? tabs$/,
    build: (m, u) => {
      const browser = m[1] === "firefox" || m[1] === "chromium" ? m[1] : undefined;
      return plan(u, {
        action: "close_tab",
        scope: "all",
        ...(browser ? { browser } : {}),
      });
    },
  },
  {
    id: "tab-close-other",
    pattern: /^close(?: all)?(?: of)?(?: the| my)? other(?: (firefox|chromium))? tabs$/,
    build: (m, u) => {
      const browser = m[1] === "firefox" || m[1] === "chromium" ? m[1] : undefined;
      return plan(u, {
        action: "close_tab",
        scope: "other",
        ...(browser ? { browser } : {}),
      });
    },
  },
  {
    id: "tab-close-matching",
    pattern: /^close all(?: of)?(?: the| my)? (.+?) tabs$/,
    build: (m, u) => {
      const words = m[1]?.trim() ?? "";
      return words ? plan(u, { action: "close_tab", tab: words, scope: "all" }) : undefined;
    },
  },
  {
    id: "tab-close",
    pattern: /^close(?: the| my)? (.+?) tab$/,
    build: async (m, u, ctx) => {
      const words = m[1] ?? "";
      if (/(?:^|\s)(?:in )?(?:a |the )?new$/.test(words)) return undefined;
      return (await hasTab(words, ctx, true))
        ? plan(u, { action: "close_tab", tab: words })
        : undefined;
    },
  },
  {
    id: "open-url:new-tab",
    pattern: /^(?:(?:just )?open )?(?:a )?new tab (?:with|to|for) (.+)$/,
    build: (m, u, ctx) => {
      const url = spokenAddress(u) ?? knownSite(m[1] ?? "", ctx, true);
      return url ? plan(u, { action: "open_url", url, new_tab: true }) : undefined;
    },
  },
  {
    id: "open-url",
    pattern:
      /^(go to|(?:go )?open|visit|browse to|navigate to|load) (.+?)(?: in (?:a |the )?new tab)?$/,
    build: (m, u, ctx) => {
      const explicitNewTab = /\bin (?:a |the )?new tab$/.test(u.text);
      const url = spokenAddress(u) ?? knownSite(m[2] ?? "", ctx, explicitNewTab);
      // "open X" or explicit "in a new tab" opens a new tab; "go to X" replaces the current page.
      const newTab = explicitNewTab || (m[1]?.endsWith("open") ?? false);
      return url ? plan(u, { action: "open_url", url, new_tab: newTab }) : undefined;
    },
  },
  {
    // Playing needs the results first: the planner picks a video in the next round and checks
    // that it plays. Searching ends at the results.
    id: "youtube",
    pattern:
      /^(play|put on|watch|search(?: for)?|find|look up) (?:me )?(.+?) (?:on|from) youtube$|^(play|put on|watch) (?:a )?youtube videos? (?:about|of|on|with) (.+)$/,
    build: (m, u) => {
      const verb = m[1] ?? m[3] ?? "";
      const query = (m[2] ?? m[4] ?? "").replace(/^(?:some|a|an) /, "");
      if (!query) return undefined;
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query).replace(/%20/g, "+")}`;
      const open: Plan = { steps: [{ action: "open_url", url }], origin: "rule", request: u.raw };
      if (/^(?:search|find|look)/.test(verb)) return { kind: "plan", plan: open };
      const remaining = "play the video that best matches the request, and make sure it plays";
      return { kind: "plan", plan: { ...open, continues: true, remaining } };
    },
  },
  {
    id: "web-search",
    pattern: /^(?:search|google|look up|search the web) (?:for )?(.+)$/,
    build: (_m, u) => {
      const query = rawAfter(
        u.raw,
        /\b(?:search the web|search|google|look up)\b(?:\s+for\b)?[\s,:]*/i,
      );
      return query ? plan(u, { action: "web_search", query }) : undefined;
    },
  },
  {
    id: "click",
    pattern: /^(?:click|tap|click on|press on) (.+)$/,
    build: async (m, u, ctx) => {
      const target = (rawAfter(u.raw, /\b(?:click on|click|tap|press on)\b[\s,:]*/i) || m[1] || "")
        .replace(/[.!?]+$/, "")
        .trim();
      if (
        !target ||
        /\b(?:this|that|it|above|below|under|over|next to|beside|other one|previous|instead)\b/i.test(
          target,
        )
      )
        return undefined;
      const focused = (await ctx.snapshot()).focused;
      const inTerm = focused !== undefined && isTerminal(focused, ctx);
      const key = spokenKeyCombo(target, !inTerm);
      if (key) return plan(u, { action: "key", combos: [key] });
      return plan(u, { action: "click", target });
    },
  },
];

const SESSION_RULES: readonly Rule[] = [
  {
    id: "session-switch",
    pattern:
      /^(?:go to|switch to|open|show|find|bring up|focus)(?: the| my)? (.+?) (?:session|conversation|chat)$|^(?:(?:go to|switch to|open|show|find|bring up|focus) )?(?:(?:the|my) )?(?:([a-z0-9-]+(?: [a-z0-9-]+)?) )?(?:session|conversation|chat) (?:(?:about|for|on|in|named|called) )?(?:(?:the|my) )?(.+)$/,
    build: async (m, u, ctx) => {
      const words = (m[1] ?? m[3] ?? "").trim();
      const app = m[2]?.trim();
      if (!words) return undefined;
      return (await hasSession(words, app, ctx))
        ? plan(u, { action: "switch_session", session: words, ...(app ? { app } : {}) })
        : undefined;
    },
  },
];

/** A line number: digits of any length, or a small spoken number. */
const lineNumber = (word: string): number | undefined =>
  /^\d{1,7}$/.test(word) ? Number(word) : parseNumber(word);

/** The file words of "open the rounds dot ts file at line 12": no verb, no line, no filler. */
function fileWords(raw: string): { file: string; line?: number } {
  const text = raw
    .trim()
    .replace(/[.!?,]+$/, "")
    .replace(
      /^(?:\W*(?:please|can you|could you)\s+)*(?:open|show|go to|switch to|jump to|bring up|find|edit)\s+/i,
      "",
    );
  const at = /\s+(?:at |on |to )?line (\S+)$/i.exec(text);
  const line = at?.[1] ? lineNumber(at[1].toLowerCase()) : undefined;
  const file = (at ? text.slice(0, at.index) : text)
    .replace(/^(?:the |my )/i, "")
    .replace(/^file /i, "");
  return { file: file.replace(/\s+file$/i, "").trim(), ...(line !== undefined ? { line } : {}) };
}

/** Only in a VS Code window, and only for what the workspace has: other "open …" go on. */
const EDITOR_RULES: readonly Rule[] = [
  {
    id: "editor-line",
    pattern: /^(?:go to|jump to|goto|scroll to) line (\w+)$/,
    build: async (m, u, ctx) => {
      const line = lineNumber(m[1] ?? "");
      const { focused } = await ctx.snapshot();
      if (line === undefined || line < 1 || !ctx.editors?.handles(focused)) return undefined;
      return plan(u, { action: "go_to_line", line });
    },
  },
  {
    id: "editor-symbol",
    pattern:
      /^(?:go to|jump to|open|show|find) (?:the )?(?:function|method|class|symbol|definition of|variable|type|interface) (.+)$/,
    build: async (m, u, ctx) => {
      const { focused } = await ctx.snapshot();
      const symbol = (
        rawAfter(
          u.raw,
          /\b(?:function|method|class|symbol|definition of|variable|type|interface)\b[\s,:]*/i,
        ) ||
        m[1] ||
        ""
      )
        .replace(/[.!?,]+$/, "")
        .trim();
      if (!symbol || !ctx.editors?.handles(focused)) return undefined;
      return plan(u, { action: "go_to_symbol", symbol });
    },
  },
  {
    id: "editor-file",
    pattern: /^(?:open|show|go to|switch to|jump to|bring up|edit) (?:the |my )?(?:file )?.+$/,
    build: async (_m, u, ctx) => {
      const { focused, windows } = await ctx.snapshot();
      if (!ctx.editors?.handles(focused)) return undefined;
      const words = fileWords(u.raw);
      const file = cleanFileQuery(words.file);
      const { line } = words;
      if (!file) return undefined;
      // "open firefox" is the app unless it is written like a file or says "file".
      if (
        !/\./.test(file) &&
        !/^(?:open|show|go to|switch to|jump to|bring up|edit) (?:the |my )?file /.test(u.text) &&
        ctx.apps.find(file)
      )
        return undefined;
      const known = await ctx.editors.hasFile(file, { windows, focused, signal: ctx.signal });
      return known
        ? plan(u, { action: "open_file", file, ...(line !== undefined ? { line } : {}) })
        : undefined;
    },
  },
];

const DIRECTION = "(left|right|up|down)";
/** An optional window name before a direction: "move (firefox )(to the )left". */
const TARGET_THEN = "(?:(.+?) )??";

/** Window operations that may name a window: "fullscreen firefox", "make kitty float". */
const TARGETED_OPS: readonly [RegExp, WindowOp][] = [
  [/^(?:close|kill|quit|exit) (.+)$/, "close"],
  [/^(?:toggle )?(?:full ?screen|maximi[sz]e) (.+)$/, "fullscreen"],
  [/^make (.+?) (?:full ?screen|big|maximi[sz]ed)$/, "fullscreen"],
  [/^(?:toggle )?float (.+)$/, "floating"],
  [/^make (.+?) float(?:ing)?$/, "floating"],
  [/^hide (.+)$/, "scratchpad_hide"],
];

const WINDOW_PHRASES: readonly [RegExp, WindowOp][] = [
  [/^(?:toggle |exit |leave )?(?:full ?screen|maximi[sz]e)$/, "fullscreen"],
  [/^(?:toggle )?(?:float|floating)$/, "floating"],
  [/^(?:toggle )?sticky$/, "sticky"],
  [/^(?:close|kill|quit)$/, "close"],
  [/^split (?:horizontal|horizontally|side by side)$/, "split_horizontal"],
  [/^split (?:vertical|vertically|top and bottom)$/, "split_vertical"],
  [/^(?:layout )?(?:tabbed|tabs)(?: layout)?$/, "layout_tabbed"],
  [/^(?:layout )?(?:stacking|stacked)(?: layout)?$/, "layout_stacking"],
  [/^(?:layout )?(?:tiling|split|default)(?: layout)?$/, "layout_split"],
  [/^(?:move (?:it |this )?)?to (?:the )?scratchpad$/, "scratchpad_hide"],
  [/^(?:show (?:the )?)?scratchpad$/, "scratchpad_show"],
];

const RESIZE: Readonly<
  Record<string, { change: "grow" | "shrink"; dimension: "width" | "height" | "size" }>
> = {
  bigger: { change: "grow", dimension: "size" },
  larger: { change: "grow", dimension: "size" },
  smaller: { change: "shrink", dimension: "size" },
  wider: { change: "grow", dimension: "width" },
  narrower: { change: "shrink", dimension: "width" },
  taller: { change: "grow", dimension: "height" },
  shorter: { change: "shrink", dimension: "height" },
};

/** The rest of the raw transcript after a command word, keeping case: "Type Hello, World." */
function rawAfter(raw: string, words: RegExp): string {
  const m = words.exec(raw);
  return m
    ? raw
        .slice(m.index + m[0].length)
        .trim()
        .replace(/\.$/, "") // Whisper ends sentences with a period
    : "";
}

export const BUILTIN_RULES: readonly Rule[] = [
  {
    id: "stop",
    pattern: /^(?:stop|cancel|abort|never ?mind|forget it)(?: (?:it|that|this))?$/,
    build: () => control("stop"),
  },
  {
    id: "sleep",
    pattern: /^(?:stop listening|go to sleep|sleep|voice off|turn (?:yourself |voice )?off)$/,
    build: () => control("sleep"),
  },
  {
    id: "yes",
    pattern: /^(?:yes|yeah|yep|yup|sure|confirm|confirmed|do it|go ahead|ok|okay|correct)$/,
    build: () => control("yes"),
  },
  {
    id: "no",
    pattern: /^(?:no|nope|nah|don't|do not|negative|wrong)$/,
    build: () => control("no"),
  },
  {
    // Not a control word: dictated "keep going" in a chat app stays the app's.
    id: "resume",
    pattern: /^(?:keep going|continue|carry on|go on|try again|finish (?:it|that|the job))$/,
    build: () => control("resume"),
  },
  {
    id: "workspace",
    pattern:
      /^(?:(?:go to|got to|switch to|open|show) (?:work ?space|desktop|space)|(?:got(?: a)? )?work ?space|(?:desktop|space)) (?:number )?(\w+)$/,
    build: async (m, u, ctx) => {
      const workspace = await existingWorkspace(m[1] ?? "", ctx);
      return workspace === undefined
        ? undefined
        : plan(u, { action: "focus_workspace", workspace });
    },
  },
  {
    id: "workspace-step",
    pattern:
      /^(?:go to |switch to )?(?:the )?(next|previous|prev|last) (?:workspace|desktop|space)$|^(?:workspace|desktop) (next|previous|back)$/,
    build: (m, u) => {
      const word = m[1] ?? m[2];
      const to =
        word === "next" ? "next" : word === "last" || word === "back" ? "back" : "previous";
      return plan(u, { action: "workspace_step", to });
    },
  },
  {
    id: "move-to-workspace",
    pattern: new RegExp(
      `^(?:move|send|put|throw) ${TARGET_THEN}to (?:workspace|desktop|space) (?:number )?(\\w+)( and (?:follow|go there|follow it|go with it))?$`,
    ),
    build: async (m, u, ctx) => {
      const target = await windowTarget(m[1], ctx);
      const workspace = await existingWorkspace(m[2] ?? "", ctx);
      return target === undefined || workspace === undefined
        ? undefined
        : plan(u, { action: "move_to_workspace", workspace, follow: Boolean(m[3]), ...target });
    },
  },
  {
    id: "focus-direction",
    pattern: new RegExp(`^(?:focus|go|look|switch) (?:to (?:the )?)?${DIRECTION}$`),
    build: (m, u) => plan(u, { action: "focus_direction", direction: m[1] as Direction }),
  },
  {
    id: "move-direction",
    pattern: new RegExp(
      `^(?:move|put|shift|push) ${TARGET_THEN}(?:(?:to|towards) (?:the )?)?${DIRECTION}$`,
    ),
    build: async (m, u, ctx) => {
      const target = await windowTarget(m[1], ctx);
      return target && plan(u, { action: "move_window", direction: m[2] as Direction, ...target });
    },
  },
  {
    id: "show-windows",
    pattern:
      /^(?:what's|what is|whats) (?:open|on (?:this |the |my )?(?:workspace|screen|desktop)s?)$|^(?:show|list) (?:me )?(?:the |all |my )?(?:open )?windows$|^where am i$/,
    build: (_m, u) => plan(u, { action: "show_windows" }),
  },
  ...SHORTCUTS.map(
    ({ id, pattern, combos }): Rule => ({
      id: `shortcut:${id}`,
      pattern,
      build: (_m, u) => plan(u, { action: "key", combos: [...combos] }),
    }),
  ),
  // Before the browser's: "open rounds.ts" looks like a web address (.ts is a country domain).
  ...EDITOR_RULES,
  ...BROWSER_RULES,
  ...MEDIA_RULES,
  ...SESSION_RULES,
  ...WINDOW_PHRASES.map(
    ([pattern, op]): Rule => ({
      id: `window:${op}`,
      pattern,
      build: (_m, u) => plan(u, { action: "window", op }),
    }),
  ),
  ...TARGETED_OPS.map(
    ([pattern, op]): Rule => ({
      id: `window:${op}:target`,
      pattern,
      build: async (m, u, ctx) => {
        const target = await windowTarget(m[1], ctx, { programsInside: op !== "close" });
        return target && plan(u, { action: "window", op, ...target });
      },
    }),
  ),
  {
    id: "resize",
    pattern:
      /^make (.+?) (wider|narrower|taller|shorter|bigger|larger|smaller)(?: by (\w+)(?: percent)?)?$/,
    build: async (m, u, ctx) => {
      const resize = RESIZE[m[2] ?? ""];
      const amount = m[3] ? parseNumber(m[3]) : undefined;
      const target = resize && (await windowTarget(m[1], ctx));
      return target
        ? plan(u, { action: "resize", ...resize, ...target, ...(amount ? { amount } : {}) })
        : undefined;
    },
  },
  {
    id: "resize:set",
    pattern:
      /^(?:make|resize|set) (.+?) (?:to )?(?:take (?:up )?)?(\w+) percent(?: (wide|tall|of the (?:screen|space|width|height)))?$/,
    build: async (m, u, ctx) => {
      const amount = parseNumber(m[2] ?? "");
      if (!amount || amount < 1 || amount > 95) return undefined;
      const target = await windowTarget(m[1], ctx);
      const dimension =
        m[3] === "tall" || m[3]?.endsWith("height")
          ? "height"
          : m[3] === "wide" || m[3]?.endsWith("width")
            ? "width"
            : "size";
      return target && plan(u, { action: "resize", change: "set", dimension, amount, ...target });
    },
  },
  {
    id: "scroll",
    pattern: /^scroll (up|down|left|right)(?: (?:by )?(\w+)(?: times)?)?$/,
    build: (m, u) => {
      const amount = m[2] ? parseNumber(m[2]) : undefined;
      return plan(u, {
        action: "scroll",
        direction: m[1] as Direction,
        ...(amount ? { amount } : {}),
      });
    },
  },
  {
    id: "page",
    pattern: /^page (up|down)$/,
    build: (m, u) => plan(u, { action: "key", combos: [m[1] === "up" ? "Page_Up" : "Page_Down"] }),
  },
  {
    id: "press",
    pattern: /^(?:press|hit|push|key) (.+)$/,
    build: (m, u) => {
      const combos = parseComboSequence(m[1] ?? "");
      return combos ? plan(u, { action: "key", combos: combos.map(formatCombo) }) : undefined;
    },
  },
  {
    id: "type",
    pattern: /^(?:type|write|dictate) (.+)$/,
    build: async (_m, u, ctx) => {
      let text = rawAfter(u.raw, /\b(?:type|write|dictate)\b[\s,:]*/i);
      const submit = /[\s,]+and (?:press )?(?:enter|submit|send)$/i;
      const withSubmit = submit.test(text);
      text = text.replace(submit, "");
      const { focused, windows } = await ctx.snapshot();
      const inTerm = focused !== undefined && isTerminal(focused, ctx);
      if (!withSubmit) {
        const key = spokenKeyCombo(text, !inTerm);
        if (key) return plan(u, { action: "key", combos: [key] });
      }
      // "Type agy in the terminal." -> type "agy" targeting the terminal instead of literally
      // typing "agy in the terminal".
      let window: string | undefined;
      const inWin =
        /\s+in\s+(?:the\s+|my\s+|this\s+)?(?:current\s+)?([a-z0-9][a-z0-9 .-]{1,24})$/i.exec(text);
      if (inWin?.[1]) {
        const winQuery = inWin[1].trim();
        const match = findAppWindow(winQuery, windows, ctx.apps, { preferFocused: true });
        if (match) {
          text = text.slice(0, inWin.index).trim();
          if (!match.focused) window = winQuery;
        } else if (ctx.apps.find(winQuery) || ctx.apps.windowNames(winQuery).length > 0) {
          // User named an app that isn't open yet ("type agy in the terminal"): let the planner
          // launch it rather than literally typing "in the terminal" into the focused window.
          return undefined;
        }
      }
      return text
        ? plan(u, {
            action: "type",
            text,
            ...(withSubmit ? { submit: true } : {}),
            ...(window ? { window } : {}),
          })
        : undefined;
    },
  },
  {
    id: "terminal-run",
    pattern:
      /^(run|start|open|launch) (?:the |a )?(.+?)(?: in (?:the |my |this )?(?:current )?terminal)?$/,
    build: async (m, u, ctx) => {
      const verb = m[1] ?? "";
      const rawName = (m[2] ?? "").trim();
      if (!rawName) return undefined;
      const explicitTerminal = /\bin (?:the |my |this )?(?:current )?terminal$/.test(u.text);
      const { focused, windows } = await ctx.snapshot();
      const focusedIsTerminal = focused !== undefined && isTerminal(focused, ctx);
      const openTerminal = focusedIsTerminal ? focused : windows.find((w) => isTerminal(w, ctx));
      if (!openTerminal) return undefined;
      const targetWindow = focusedIsTerminal ? {} : { window: "terminal" };

      // 1. Named CLI tools from dictation targets (e.g. "Antigravity CLI" -> "agy").
      const cliTool = ctx.cliTools?.find(
        (t) => t.name.toLowerCase() === rawName || t.command.toLowerCase() === rawName,
      );
      if (cliTool) {
        return plan(u, { action: "type", text: cliTool.command, submit: true, ...targetWindow });
      }

      // 2. Frequent shell-history commands on "run/start <cmd>" when a terminal is focused
      // (or "in the terminal" was explicitly spoken).
      if ((verb === "run" || verb === "start") && (focusedIsTerminal || explicitTerminal)) {
        if (!explicitTerminal && ctx.apps.find(rawName)) return undefined;
        const history = await ctx.commandHistory?.topCommands(40).catch(() => []);
        const match = history?.find((cmd) => cmd.toLowerCase() === rawName);
        if (match) {
          return plan(u, { action: "type", text: match, submit: true, ...targetWindow });
        }
      }
      return undefined;
    },
  },
  {
    id: "open",
    pattern: /^(?:open|launch|start|run) (?:the |a |a new |new )?(.+?)(?: app| window)?$/,
    build: async (m, u, ctx) => {
      const name = m[1] ?? "";
      const app = ctx.apps.find(name);
      return app ? plan(u, { action: "launch", app: app.name }) : undefined;
    },
  },
  {
    id: "focus-window",
    pattern: /^(?:focus|switch to|go to|show|bring up) (.+)$/,
    build: async (m, u, ctx) => {
      const words = m[1] ?? "";
      const window = findAppWindow(words, (await ctx.snapshot()).windows, ctx.apps);
      if (!window) return undefined;
      const query = hasWindowQualifier(words) ? words.trim() : window.app || window.title;
      return plan(u, { action: "focus_window", query });
    },
  },
];

export interface Macro {
  readonly phrase: string;
  readonly steps: readonly Step[];
}

export function macroRules(macros: readonly Macro[]): Rule[] {
  return macros.map((macro) => {
    const phrase = normalizeText(macro.phrase);
    const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return {
      id: `macro:${phrase}`,
      pattern: new RegExp(`^${escaped}$`),
      build: (_m, u): Intent => {
        const p: Plan = { steps: macro.steps, origin: "macro", request: u.raw };
        return { kind: "plan", plan: p };
      },
    };
  });
}

const CONTROL_RULES = BUILTIN_RULES.filter((r) => ["stop", "sleep", "yes", "no"].includes(r.id));

/**
 * Commands about voxwm itself ("stop", "yes"), recognised without any desktop state so the daemon
 * can act on them even while another command is still running.
 */
export function matchControl(utterance: Utterance): Exclude<ControlCommand, "resume"> | undefined {
  const rule = CONTROL_RULES.find((r) => r.pattern.test(utterance.text));
  return rule?.id as Exclude<ControlCommand, "resume"> | undefined;
}

/** Verbs that start a second command after "and": "open firefox and play some music". */
const NEXT_COMMAND =
  "open|launch|start|go|switch|move|put|send|close|kill|quit|make|play|type|search|look|focus|show|run|split|resize|fullscreen|maximize|bring";

const COMPOUND = new RegExp(
  `\\b(?:and |and also |then |after that |afterwards )(?:then )?(?:${NEXT_COMMAND})\\b`,
);

/**
 * Whether an utterance holds more than one command ("go to workspace 1 then open a terminal").
 * Fixed phrases match one command, so these go to the planner whole. "type ls and press enter",
 * "press ctrl l then ctrl c" and "move it to workspace 2 and follow" stay single commands.
 */
export function isCompound(text: string): boolean {
  return COMPOUND.test(text);
}

export interface RuleResolverOptions {
  /** Extra or overridden spoken site names → URLs. */
  readonly sites?: Readonly<Record<string, string>>;
  /** Named CLI tools (e.g. Antigravity CLI -> agy). */
  readonly cliTools?: readonly CliToolFact[];
  /** Frequent shell-history commands, for fast "run <cmd>" in a focused terminal. */
  readonly commandHistory?: CommandHistory;
}

export class RuleResolver implements Resolver {
  readonly name = "rules";
  readonly instant = true;
  readonly #rules: readonly Rule[];
  readonly #options: RuleResolverOptions | undefined;

  constructor(rules: readonly Rule[], options?: RuleResolverOptions) {
    this.#rules = rules;
    this.#options = options;
  }

  async resolve(utterance: Utterance, context: ResolveContext): Promise<Intent | undefined> {
    // Several commands, or a later round of a multi-step request: the planner's job.
    if (isCompound(utterance.text) || context.remaining || context.history?.length)
      return undefined;
    const ctx: ResolveContext = this.#options
      ? {
          ...context,
          ...(this.#options.sites && !context.sites ? { sites: this.#options.sites } : {}),
          ...(this.#options.cliTools && !context.cliTools
            ? { cliTools: this.#options.cliTools }
            : {}),
          ...(this.#options.commandHistory && !context.commandHistory
            ? { commandHistory: this.#options.commandHistory }
            : {}),
        }
      : context;
    for (const rule of this.#rules) {
      const match = rule.pattern.exec(utterance.text);
      if (!match) continue;
      const intent = await rule.build(match, utterance, ctx);
      if (intent) return intent;
    }
    return undefined;
  }
}
