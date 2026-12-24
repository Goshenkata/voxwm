import type { Plan } from "../actions/schema.ts";
import type { AppCatalog } from "../apps/catalog.ts";
import type { CliToolFact } from "../apps/system.ts";
import type { BrowserServices } from "../browser/types.ts";
import type { WindowInfo, WorkspaceInfo } from "../desktop/types.ts";
import type { CommandHistory } from "../integrations/history.ts";
import type { EditorServices } from "../integrations/vscode.ts";
import type { SessionServices } from "../sessions/types.ts";

/** Commands about voxwm itself rather than the desktop. "resume" continues an unfinished request. */
export type ControlCommand = "stop" | "sleep" | "yes" | "no" | "resume";

export type Intent =
  | { readonly kind: "plan"; readonly plan: Plan }
  | { readonly kind: "control"; readonly command: ControlCommand }
  /** `cutOff`: the start of a command; the next utterance may be the rest. */
  | { readonly kind: "ignore"; readonly reason: string; readonly cutOff?: boolean };

export interface Utterance {
  /** As transcribed, with case and punctuation, for typing text verbatim. */
  readonly raw: string;
  /** Lowercase, without punctuation, fillers or politeness. */
  readonly text: string;
  /** Started with the command word: a command even where speech is otherwise dictation. */
  readonly addressed?: boolean;
}

export interface DesktopSnapshot {
  readonly focused: WindowInfo | undefined;
  readonly windows: readonly WindowInfo[];
  readonly workspaces: readonly WorkspaceInfo[];
}

export interface ResolveContext {
  /** Fetched on first use and then reused for this utterance. */
  snapshot(): Promise<DesktopSnapshot>;
  readonly apps: AppCatalog;
  readonly browser: BrowserServices;
  readonly sessions: SessionServices;
  /** VS Code, when the integration is on. */
  readonly editors?: EditorServices;
  /** Spoken site names → URLs (optional overrides merged over built-in common sites). */
  readonly sites?: Readonly<Record<string, string>>;
  /** Named CLI tools (e.g. Antigravity CLI -> agy), for direct terminal-launch rules. */
  readonly cliTools?: readonly CliToolFact[];
  /** Frequent shell-history commands, for direct "run <cmd>" rules when a terminal is focused. */
  readonly commandHistory?: CommandHistory;
  readonly signal: AbortSignal;
  /** Steps already done for this request, when the planner is asked to continue it. */
  readonly history?: readonly string[];
  /** Recent completed/failed voice turns (short-term memory for vague follow-ups). */
  readonly recentHistory?: readonly string[];
  /** What the planner said was left to do, when it is asked to continue. */
  readonly remaining?: string;
  /** The desktop view text, when the caller has just looked (the planner then doesn't look again). */
  readonly view?: string;
  /** The planner said it was done, but its last steps' effect couldn't be seen yet: check it. */
  readonly verify?: boolean;
  /** Base64 screenshot of the focused monitor, attached when the planner asked to look or after a failure. */
  readonly screenImage?: string;
}

/** Turns an utterance into an intent, or returns undefined to let the next resolver try. */
export interface Resolver {
  readonly name: string;
  /** Answers at once, without a model: may interrupt a request that is taking long. */
  readonly instant?: boolean;
  resolve(utterance: Utterance, context: ResolveContext): Promise<Intent | undefined>;
}
