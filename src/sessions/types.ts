/**
 * App-agnostic agent session layer: providers (Claude Code, Claude Desktop, Gemini CLI, agy,
 * Antigravity…) implement `SessionProvider`; the registry lists, matches and dispatches focus,
 * and `SessionsIntegration` renders view lines under each session's window.
 */
import type { Desktop, WindowInfo } from "../desktop/types.ts";
import type { ItemMatcher } from "../util/match.ts";

/** One live session or conversation reported by a `SessionProvider`. */
export interface AgentSession {
  /** Provider id, e.g. "claude-code", "claude-desktop", "gemini-cli", "agy". */
  readonly provider: string;
  /** Provider-unique session identifier. */
  readonly id: string;
  /** Human-readable session title. */
  readonly title: string;
  /** Working directory, when the session is tied to a folder. */
  readonly cwd?: string | undefined;
  /** Short state tag, e.g. "idle" or "busy". */
  readonly status?: string | undefined;
  /** True when this session is currently active in its host window. */
  readonly current?: boolean | undefined;
  /** Window-manager window id this session lives in, if known. */
  readonly windowId?: number | undefined;
  /** Optional opaque provider-owned data used when focusing this session. */
  readonly meta?: unknown;
}

export interface SessionListRequest {
  readonly windows: readonly WindowInfo[];
  readonly signal: AbortSignal;
}

export interface SessionFocusContext {
  readonly desktop: Desktop;
  readonly windows: readonly WindowInfo[];
  readonly signal: AbortSignal;
  /** Non-fatal message for the user (e.g. when a provider can only focus the app window). */
  notify(title: string, body: string): void;
}

/**
 * Implemented once per agent app or CLI. Registering a new provider only requires adding its
 * implementation, its config block, and wiring it into `compose.ts`.
 */
export interface SessionProvider {
  /** Unique provider id, e.g. "claude-code", "agy", "antigravity-desktop". */
  readonly id: string;
  /** Short label used in view lines and for matching `app`, e.g. "claude session", "agy session". */
  readonly kind: string;
  /** Optional extra spoken names that narrow `app` to this provider, e.g. ["claude", "claude code"]. */
  readonly aliases?: readonly string[];
  /** Live sessions with `windowId` resolved where possible. */
  sessions(request: SessionListRequest): Promise<readonly AgentSession[]>;
  /** Brings `session` to the front (kitty tab/pane, deep link, picker keys, and WM focus). */
  focus(session: AgentSession, context: SessionFocusContext): Promise<void>;
}

/** Picks the session a spoken description means, or undefined. */
export type SessionMatcher = ItemMatcher<AgentSession>;

export interface SessionLookup {
  readonly query: string;
  /** Optional provider id or kind words to narrow by, e.g. "claude" or "antigravity". */
  readonly app?: string | undefined;
}

export interface SessionEntry {
  readonly session: AgentSession;
  readonly provider: SessionProvider;
}

/** App-agnostic session operations used by rules, action handlers and the view. */
export interface SessionServices {
  /** Live sessions across all enabled providers (failing or slow providers add nothing). */
  list(request: SessionListRequest): Promise<readonly SessionEntry[]>;
  /** Picks the best matching session, optionally narrowed by `app`. */
  find(lookup: SessionLookup, request: SessionListRequest): Promise<SessionEntry | undefined>;
  /** Finds the matching session and asks its provider to focus it. */
  switchTo(lookup: SessionLookup, context: SessionFocusContext): Promise<AgentSession>;
}
