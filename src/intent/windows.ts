import type { AppCatalog } from "../apps/catalog.ts";
import type { WindowInfo } from "../desktop/types.ts";
import { parseNumber } from "./normalize.ts";

export type WindowPosition = "left" | "right" | "top" | "bottom";

export interface ParsedWindowQuery {
  readonly base: string;
  readonly position?: WindowPosition;
  readonly other: boolean;
  readonly workspace?: string;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const GENERIC_WINDOW = /^(?:window|app|application|one|pane|tile)$/;

/**
 * Extracts spatial ("on the left", "right"), inactive ("other", "unfocused") and workspace
 * ("on workspace 2") qualifiers from a window query, leaving the base app/title words.
 */
export function parseWindowQuery(query: string): ParsedWindowQuery {
  let rest = norm(query);
  let workspace: string | undefined;
  let position: WindowPosition | undefined;
  let other = false;

  const wsMatch = /\b(?:on|in)\s+(?:workspace|desktop|space)\s+(?:number\s+)?(\w+)\b/.exec(rest);
  if (wsMatch?.[1]) {
    const n = parseNumber(wsMatch[1]);
    workspace = n !== undefined ? String(n) : wsMatch[1];
    rest =
      `${rest.slice(0, wsMatch.index)} ${rest.slice(wsMatch.index + wsMatch[0].length)}`.trim();
  }

  const posPatterns: readonly [RegExp, WindowPosition][] = [
    [/\b(?:on the left(?: side)?|to the left|leftmost|left side|left)\b/, "left"],
    [/\b(?:on the right(?: side)?|to the right|rightmost|right side|right)\b/, "right"],
    [/\b(?:on the top|at the top|on top|topmost|upper|above|top)\b/, "top"],
    [/\b(?:on the bottom|at the bottom|bottommost|lower|below|bottom)\b/, "bottom"],
  ];
  for (const [re, pos] of posPatterns) {
    const m = re.exec(rest);
    if (m) {
      position = pos;
      rest = `${rest.slice(0, m.index)} ${rest.slice(m.index + m[0].length)}`.trim();
      break;
    }
  }

  const otherRe = /\b(?:other|unfocused|inactive|background)\b/;
  if (otherRe.test(rest)) {
    other = true;
    rest = rest.replace(otherRe, " ").trim();
  }

  const base = rest
    .replace(/\s+/g, " ")
    .replace(/^(?:the|my|a|an)\s+/, "")
    .replace(/\s+(?:window|app|application|one)$/, "")
    .trim();

  return {
    base: GENERIC_WINDOW.test(base) ? "" : base,
    ...(position ? { position } : {}),
    other,
    ...(workspace ? { workspace } : {}),
  };
}

/** Whether a query narrows the window by position, focus state, or workspace. */
export function hasWindowQualifier(query: string): boolean {
  const parsed = parseWindowQuery(query);
  return Boolean(parsed.position || parsed.other || parsed.workspace);
}

function matchScore(query: string, window: WindowInfo): number {
  const app = norm(window.app);
  const title = norm(window.title);
  if (app && app === query) return 4;
  // "firefox window" contains the app; a whole sentence that mentions firefox does not count.
  if (app && (app.includes(query) || (query.includes(app) && query.split(" ").length <= 3)))
    return 3;
  // Whisper splits compound app names ("anti-gravity" -> "anti gravity" vs "antigravity-app").
  const compactQuery = query.replace(/ /g, "");
  if (app && compactQuery.length >= 4 && query.split(" ").length <= 3) {
    const compactApp = app.replace(/ /g, "");
    if (
      compactApp.includes(compactQuery) ||
      (compactApp.length >= 4 && compactQuery.includes(compactApp))
    )
      return 3;
  }
  if (` ${title} `.includes(` ${query} `)) return 2;
  if (query.split(" ").every((word) => title.includes(word))) return 1;
  return 0;
}

function positionKey(window: WindowInfo, position: WindowPosition): number {
  const cx = window.rect.x + window.rect.width / 2;
  const cy = window.rect.y + window.rect.height / 2;
  switch (position) {
    case "left":
      return cx;
    case "right":
      return -cx;
    case "top":
      return cy;
    case "bottom":
      return -cy;
  }
}

function pickFromParsed(
  parsed: ParsedWindowQuery,
  windows: readonly WindowInfo[],
  preferFocused: boolean,
): WindowInfo | undefined {
  const { base, position, other, workspace } = parsed;
  if (!base && !position && !other && !workspace) return undefined;

  let pool = windows;
  if (workspace !== undefined) {
    pool = pool.filter((w) => w.workspace.toLowerCase() === workspace.toLowerCase());
  }
  if (other) {
    pool = pool.filter((w) => !w.focused);
  }
  if (pool.length === 0) return undefined;

  const current = windows.find((w) => w.focused)?.workspace;
  const scored = base
    ? pool
        .map((window) => ({ window, score: matchScore(base, window) }))
        .filter((entry) => entry.score > 0)
    : pool.map((window) => ({ window, score: 1 }));
  if (scored.length === 0) return undefined;

  if (position) {
    const maxScore = Math.max(...scored.map((e) => e.score));
    let tied = scored.filter((e) => e.score === maxScore).map((e) => e.window);
    if (workspace === undefined && current !== undefined) {
      const onCurrent = tied.filter((w) => w.workspace === current);
      if (onCurrent.length > 0) tied = onCurrent;
    }
    return tied.sort((a, b) => positionKey(a, position) - positionKey(b, position))[0];
  }

  let best: WindowInfo | undefined;
  let bestScore = -1;
  for (const { window, score } of scored) {
    const here = workspace === undefined && current !== undefined && window.workspace === current;
    // "switch to firefox" wants another firefox window; "close firefox" the one in front.
    const focusBonus = other ? 0 : window.focused === preferFocused ? 0.25 : 0;
    const ranked = score + (here ? 0.5 : 0) + focusBonus;
    if (ranked > bestScore) {
      best = window;
      bestScore = ranked;
    }
  }
  return best;
}

/**
 * The open window that best matches a spoken name: its app first ("firefox"), then words from its
 * title ("the readme"), honoring optional spatial ("on the left"), inactive ("other"), or
 * workspace ("on workspace 2") qualifiers.
 */
export function findWindow(
  query: string,
  windows: readonly WindowInfo[],
  { preferFocused = false }: { preferFocused?: boolean } = {},
): WindowInfo | undefined {
  return pickFromParsed(parseWindowQuery(query), windows, preferFocused);
}

/**
 * Like findWindow, but a name that means an app ("the terminal", "my browser") first finds that
 * app's windows (kitty, firefox), preserving any spatial/other/workspace qualifiers.
 */
export function findAppWindow(
  query: string,
  windows: readonly WindowInfo[],
  apps: Pick<AppCatalog, "windowNames">,
  options: { preferFocused?: boolean } = {},
): WindowInfo | undefined {
  const parsed = parseWindowQuery(query);
  const preferFocused = options.preferFocused ?? false;
  if (parsed.base) {
    for (const candidate of apps.windowNames(parsed.base)) {
      const window = pickFromParsed({ ...parsed, base: norm(candidate) }, windows, preferFocused);
      if (window) return window;
    }
  }
  return pickFromParsed(parsed, windows, preferFocused);
}
