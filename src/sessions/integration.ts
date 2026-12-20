/**
 * One generic `WindowIntegration` for all session providers: lists each live session under its
 * `windowId` as `<kind>: "<title>" [<status>][ [current]] in <~/cwd>`. Providers never implement
 * `describe` themselves.
 */
import { contractHome } from "../config/paths.ts";
import { clip, type ViewRequest, type WindowIntegration } from "../integrations/types.ts";
import type { AgentSession, SessionServices } from "./types.ts";

export interface SessionsViewLimits {
  readonly perProvider: number;
  readonly titleLength: number;
}

const DEFAULT_LIMITS: SessionsViewLimits = { perProvider: 12, titleLength: 60 };

export function formatSessionLine(kind: string, session: AgentSession, titleLength = 60): string {
  const title = clip(session.title, titleLength);
  const status = session.status ? ` [${session.status}]` : "";
  const current = session.current ? " [current]" : "";
  const where = session.cwd ? ` in ${contractHome(session.cwd)}` : "";
  return `${kind}: "${title}"${status}${current}${where}`;
}

export class SessionsIntegration implements WindowIntegration {
  readonly id = "sessions";
  readonly #sessions: SessionServices;
  readonly #limits: SessionsViewLimits;

  constructor(sessions: SessionServices, limits: Partial<SessionsViewLimits> = {}) {
    this.#sessions = sessions;
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
  }

  async describe({ windows, signal }: ViewRequest): Promise<Map<number, string[]>> {
    if (this.#limits.perProvider <= 0) return new Map();
    const entries = await this.#sessions.list({ windows, signal });
    const lines = new Map<number, string[]>();
    const counts = new Map<string, number>();
    for (const { session, provider } of entries) {
      if (session.windowId === undefined) continue;
      const shown = counts.get(provider.id) ?? 0;
      if (shown >= this.#limits.perProvider) continue;
      const line = formatSessionLine(provider.kind, session, this.#limits.titleLength);
      const under = lines.get(session.windowId) ?? [];
      // Sessions that read the same (untitled ones, clipped titles) can't be told apart by voice:
      // one line for them all saves the planner's tokens.
      if (under.includes(line)) continue;
      counts.set(provider.id, shown + 1);
      lines.set(session.windowId, [...under, line]);
    }
    return lines;
  }
}
