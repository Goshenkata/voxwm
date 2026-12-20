import type { AppCatalog } from "../apps/catalog.ts";
import type { WindowInfo } from "../desktop/types.ts";

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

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

/**
 * The open window that best matches a spoken name: its app first ("firefox"), then words from its
 * title ("the readme"). Among equal matches, prefers one on the current workspace (so "the
 * terminal" never means one elsewhere while there's one in front of you), then the unfocused one
 * (or the focused one).
 */
export function findWindow(
  query: string,
  windows: readonly WindowInfo[],
  { preferFocused = false }: { preferFocused?: boolean } = {},
): WindowInfo | undefined {
  const q = norm(query)
    .replace(/^(?:the|my)\s+/, "")
    .replace(/\s+(?:window|app)$/, "");
  if (!q) return undefined;
  const current = windows.find((w) => w.focused)?.workspace;
  let best: WindowInfo | undefined;
  let bestScore = 0;
  for (const window of windows) {
    const score = matchScore(q, window);
    const here = current !== undefined && window.workspace === current;
    // "switch to firefox" wants another firefox window; "close firefox" the one in front.
    const ranked = score + (here ? 0.5 : 0) + (window.focused === preferFocused ? 0.25 : 0);
    if (score > 0 && ranked > bestScore) {
      best = window;
      bestScore = ranked;
    }
  }
  return best;
}

/**
 * Like findWindow, but a name that means an app ("the terminal", "my browser") first finds that
 * app's windows (kitty, firefox), then falls back to matching window names and titles.
 */
export function findAppWindow(
  query: string,
  windows: readonly WindowInfo[],
  apps: Pick<AppCatalog, "windowNames">,
  options: { preferFocused?: boolean } = {},
): WindowInfo | undefined {
  const name = norm(query)
    .replace(/^(?:the|my|a)\s+/, "")
    .replace(/\s+(?:window|app)$/, "");
  for (const candidate of apps.windowNames(name)) {
    const window = findWindow(candidate, windows, options);
    if (window) return window;
  }
  return findWindow(query, windows, options);
}
