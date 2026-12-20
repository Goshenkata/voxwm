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
  if (app && (app.includes(query) || query.includes(app))) return 3;
  if (` ${title} `.includes(` ${query} `)) return 2;
  if (query.split(" ").every((word) => title.includes(word))) return 1;
  return 0;
}

/**
 * The open window that best matches a spoken name: its app first ("firefox"), then words from its
 * title ("the readme"). Among equal matches, prefers the unfocused one (or the focused one).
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
  let best: WindowInfo | undefined;
  let bestScore = 0;
  for (const window of windows) {
    const score = matchScore(q, window);
    // "switch to firefox" wants another firefox window; "close firefox" the one in front.
    const ranked = score + (window.focused === preferFocused ? 0.5 : 0);
    if (score > 0 && ranked > bestScore) {
      best = window;
      bestScore = ranked;
    }
  }
  return best;
}
