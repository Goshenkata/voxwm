import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { KittyHelper, type KittyOsWindow, type KittyRemote } from "../src/integrations/kitty.ts";
import {
  AgyCliProvider,
  type AgyPresenceInspector,
  type AgySummarySource,
  conversationIdFromArgs,
  isInteractiveAgyCmdline,
  parsePresenceLockTarget,
  SqliteAgySummarySource,
} from "../src/sessions/agy.ts";
import {
  type AntigravitySummaryRow,
  firstWorkspacePath,
  normalizeAntigravityStatus,
  parseAnnotationPbtxt,
  resolveConversationTitle,
} from "../src/sessions/antigravity-db.ts";
import { formatSessionLine, SessionsIntegration } from "../src/sessions/integration.ts";
import { FuzzySessionMatcher, SessionRegistry } from "../src/sessions/registry.ts";
import { fakeDesktop, windowInfo } from "./helpers.ts";

const signal = () => new AbortController().signal;

const UUID_A = "9a24fc85-2169-4c76-b53f-acbcc3be070a";
const UUID_B = "1f96d667-1c0b-4aae-b37a-075c72961c85";
const UUID_C = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function createSummaryDb(
  dbPath: string,
  rows: Partial<AntigravitySummaryRow & { killed?: number; parent_conversation_id?: string }>[],
): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        title text NOT NULL DEFAULT '',
        preview text NOT NULL DEFAULT '',
        workspace_uris text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT '',
        source text NOT NULL DEFAULT '',
        project_id text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '',
        not_fully_idle numeric NOT NULL DEFAULT 0,
        killed numeric NOT NULL DEFAULT 0,
        last_modified_time datetime NOT NULL DEFAULT ''
      );
    `);
    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, workspace_uris, status, source, project_id,
        parent_conversation_id, not_fully_idle, killed, last_modified_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of rows) {
      insert.run(
        row.conversation_id ?? UUID_A,
        row.title ?? "",
        row.preview ?? "",
        row.workspace_uris ?? "",
        row.status ?? "",
        row.source ?? "",
        row.project_id ?? "",
        row.parent_conversation_id ?? "",
        row.not_fully_idle ? 1 : 0,
        row.killed ? 1 : 0,
        row.last_modified_time ?? "2026-12-20 12:00:00+00:00",
      );
    }
  } finally {
    db.close();
  }
}

function fakeKittyRemote(osWindowsBySocket: Record<string, KittyOsWindow[]>): {
  remote: KittyRemote;
  calls: string[];
} {
  const calls: string[] = [];
  const remote: KittyRemote = {
    sockets: async () => Object.keys(osWindowsBySocket),
    pid: async (socket) => {
      const m = /-(\d+)$/.exec(socket);
      return m ? Number(m[1]) : undefined;
    },
    list: async (socket) => osWindowsBySocket[socket] ?? [],
    text: async () => "",
    focusWindow: async (socket, id) => {
      calls.push(`focus-window:${socket}:${id}`);
    },
    focusTab: async (socket, id) => {
      calls.push(`focus-tab:${socket}:${id}`);
    },
  };
  return { remote, calls };
}

describe("antigravity-db helpers", () => {
  it("parses workspace file:// URIs and plain paths", () => {
    expect(firstWorkspacePath('["file:///home/user/Projects/voxwm"]')).toBe(
      "/home/user/Projects/voxwm",
    );
    expect(firstWorkspacePath('["file:///home/user/My%20Docs"]')).toBe("/home/user/My Docs");
    expect(firstWorkspacePath('["/tmp/plain"]')).toBe("/tmp/plain");
    expect(firstWorkspacePath("")).toBeUndefined();
    expect(firstWorkspacePath("not json")).toBeUndefined();
    expect(firstWorkspacePath("[]")).toBeUndefined();
  });

  it("normalizes CASCADE_RUN_STATUS and not_fully_idle", () => {
    expect(normalizeAntigravityStatus("CASCADE_RUN_STATUS_RUNNING", 0)).toBe("running");
    expect(normalizeAntigravityStatus("CASCADE_RUN_STATUS_BUSY", 0)).toBe("running");
    expect(normalizeAntigravityStatus("CASCADE_RUN_STATUS_IDLE", 1)).toBe("running");
    expect(normalizeAntigravityStatus("CASCADE_RUN_STATUS_CANCELING", 1)).toBe("canceling");
    expect(normalizeAntigravityStatus("CASCADE_RUN_STATUS_IDLE", 0)).toBe("idle");
    expect(normalizeAntigravityStatus("", 0)).toBe("idle");
  });

  it("resolves fallback title order: title -> clipped preview -> folder -> short UUID", () => {
    expect(
      resolveConversationTitle({
        title: "Voice Dictation",
        preview: "ignored",
        cwd: "/home/u/voxwm",
        id: UUID_A,
      }),
    ).toBe("Voice Dictation");
    expect(
      resolveConversationTitle({
        title: "   ",
        preview: "First line of prompt\nsecond line",
        cwd: "/home/u/voxwm",
        id: UUID_A,
      }),
    ).toBe("First line of prompt");
    expect(
      resolveConversationTitle({ title: "", preview: "", cwd: "/home/u/voxwm", id: UUID_A }),
    ).toBe("voxwm");
    expect(resolveConversationTitle({ id: UUID_A })).toBe(UUID_A.slice(0, 8));
  });

  it("parses pbtxt annotations for archived flag and custom title", () => {
    expect(parseAnnotationPbtxt('title: "Renamed \\"Chat\\""\narchived: true\n')).toEqual({
      archived: true,
      title: 'Renamed "Chat"',
    });
    expect(parseAnnotationPbtxt("last_user_view_time: { seconds: 123 }\n")).toEqual({
      archived: false,
    });
  });
});

describe("agy command-line and presence detection", () => {
  it("distinguishes interactive agy TUI invocations from headless/subcommand runs", () => {
    expect(isInteractiveAgyCmdline(["agy"])).toBe(true);
    expect(isInteractiveAgyCmdline(["/usr/bin/agy", "-c"])).toBe(true);
    expect(isInteractiveAgyCmdline(["agy", "-r", UUID_A])).toBe(true);
    expect(isInteractiveAgyCmdline(["agy", "--model", "gemini-flash", "--continue"])).toBe(true);
    expect(isInteractiveAgyCmdline(["agy", "agentview"])).toBe(true);
    expect(isInteractiveAgyCmdline(["agy", "-i", "fix tests"])).toBe(true);

    // Non-interactive invocations must be ignored
    expect(isInteractiveAgyCmdline(["agy", "-p", "reply with ok"])).toBe(false);
    expect(isInteractiveAgyCmdline(["agy", "--print", "hi"])).toBe(false);
    expect(isInteractiveAgyCmdline(["agy", "--prompt=hi"])).toBe(false);
    expect(isInteractiveAgyCmdline(["agy", "--hub", "--hub-port=4400"])).toBe(false);
    expect(isInteractiveAgyCmdline(["agy", "server"])).toBe(false);
    expect(isInteractiveAgyCmdline(["agy", "acp"])).toBe(false);
    expect(isInteractiveAgyCmdline(["agy", "mic-serve", "--addr", "127.0.0.1:0"])).toBe(false);
    expect(isInteractiveAgyCmdline(["agy", "conversations", "list"])).toBe(false);
    expect(isInteractiveAgyCmdline(["agy", "--model", "flash", "server"])).toBe(false);
    expect(isInteractiveAgyCmdline(["claude"])).toBe(false);
    expect(isInteractiveAgyCmdline([])).toBe(false);
  });

  it("extracts explicit conversation UUIDs from CLI args", () => {
    expect(conversationIdFromArgs(["agy", "-r", UUID_A])).toBe(UUID_A);
    expect(conversationIdFromArgs(["agy", "--resume", UUID_B])).toBe(UUID_B);
    expect(conversationIdFromArgs(["agy", `--conversation=${UUID_A}`])).toBe(UUID_A);
    expect(conversationIdFromArgs(["agy", "-r", "not-a-uuid"])).toBeUndefined();
    expect(conversationIdFromArgs(["agy"])).toBeUndefined();
  });

  it("parses presence lock targets inside the configured presence directory", () => {
    const dir = "/home/user/.gemini/antigravity-cli/presence";
    expect(parsePresenceLockTarget(`${dir}/${UUID_A}.lock`, dir)).toBe(UUID_A);
    expect(parsePresenceLockTarget(`${dir}/stale.lock`, dir)).toBeUndefined();
    expect(parsePresenceLockTarget(`/other/presence/${UUID_A}.lock`, dir)).toBeUndefined();
  });
});

describe("SqliteAgySummarySource", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("reads conversation summaries read-only by id and ignores killed rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-agy-db-"));
    dirs.push(dir);
    createSummaryDb(join(dir, "conversation_summaries.db"), [
      {
        conversation_id: UUID_A,
        title: "GitHub PR Review",
        workspace_uris: '["file:///home/u/Projects/voxwm"]',
        status: "CASCADE_RUN_STATUS_RUNNING",
        not_fully_idle: 1,
      },
      {
        conversation_id: UUID_B,
        title: "Killed Chat",
        killed: 1,
      },
    ]);

    const source = new SqliteAgySummarySource(dir);
    const map = await source.summaries([UUID_A, UUID_B, UUID_C], signal());
    expect([...map.keys()]).toEqual([UUID_A]);
    expect(map.get(UUID_A)).toMatchObject({
      conversation_id: UUID_A,
      title: "GitHub PR Review",
      status: "CASCADE_RUN_STATUS_RUNNING",
    });
  });

  it("returns an empty map when the database does not exist", async () => {
    const source = new SqliteAgySummarySource("/tmp/nonexistent-voxwm-agy-dir");
    const map = await source.summaries([UUID_A], signal());
    expect(map.size).toBe(0);
  });
});

describe("AgyCliProvider", () => {
  it("lists interactive agy panes, enriches from DB, skips headless panes, and focuses tab/pane/WM", async () => {
    const kittyWin = windowInfo({
      id: 10,
      app: "kitty",
      title: "agy",
      workspace: "7",
      pid: 500,
      focused: false,
    });
    const { remote, calls } = fakeKittyRemote({
      "/run/user/1000/kitty-500": [
        {
          id: 1,
          is_focused: false,
          tabs: [
            {
              id: 11,
              title: "agy",
              is_active: true,
              windows: [
                {
                  id: 101,
                  title: "agy",
                  pid: 601,
                  cwd: "/home/u/Projects/alpha",
                  is_active: true,
                  at_prompt: false,
                  foreground_processes: [{ pid: 701, cmdline: ["/usr/bin/agy"] }],
                },
              ],
            },
            {
              id: 12,
              title: "agy",
              is_active: false,
              windows: [
                {
                  id: 102,
                  title: "agy",
                  pid: 602,
                  cwd: "/home/u/Projects/beta",
                  is_active: true,
                  at_prompt: false,
                  foreground_processes: [{ pid: 702, cmdline: ["agy", "-c"] }],
                },
                {
                  id: 103,
                  title: "agy",
                  pid: 603,
                  cwd: "/home/u/Projects/gamma",
                  is_active: false,
                  at_prompt: false,
                  // Headless invocation must be excluded
                  foreground_processes: [{ pid: 703, cmdline: ["agy", "-p", "hi"] }],
                },
                {
                  id: 104,
                  title: "agy",
                  pid: 604,
                  cwd: "/home/u/Projects/fresh",
                  is_active: false,
                  at_prompt: false,
                  // Fresh interactive agy with no lock yet
                  foreground_processes: [{ pid: 704, cmdline: ["agy"] }],
                },
              ],
            },
          ],
        },
      ],
    });

    const presence: AgyPresenceInspector = {
      conversationIdForPid: async (pid) =>
        pid === 701 ? UUID_A : pid === 702 ? UUID_B : undefined,
    };
    const summaries: AgySummarySource = {
      summaries: async () =>
        new Map<string, AntigravitySummaryRow>([
          [
            UUID_A,
            {
              conversation_id: UUID_A,
              title: "Big Data Assignment Setup",
              preview: "",
              workspace_uris: '["file:///home/u/Projects/alpha"]',
              status: "CASCADE_RUN_STATUS_IDLE",
              source: "",
              project_id: "",
              not_fully_idle: 0,
              last_modified_time: "2026-12-20 12:00:00+00:00",
            },
          ],
          [
            UUID_B,
            {
              conversation_id: UUID_B,
              title: "",
              preview: "Refactor voice pipeline for Wayland",
              workspace_uris: '["file:///home/u/Projects/beta"]',
              status: "CASCADE_RUN_STATUS_RUNNING",
              source: "",
              project_id: "",
              not_fully_idle: 1,
              last_modified_time: "2026-12-20 12:01:00+00:00",
            },
          ],
        ]),
    };

    const helper = new KittyHelper(remote, 0);
    const provider = new AgyCliProvider(helper, presence, summaries);
    const sessions = await provider.sessions({ windows: [kittyWin], signal: signal() });

    expect(sessions).toHaveLength(3);
    expect(sessions[0]).toMatchObject({
      provider: "agy",
      id: UUID_A,
      title: "Big Data Assignment Setup",
      cwd: "/home/u/Projects/alpha",
      status: "idle",
      current: true,
      windowId: 10,
    });
    expect(sessions[1]).toMatchObject({
      provider: "agy",
      id: UUID_B,
      title: "Refactor voice pipeline for Wayland",
      cwd: "/home/u/Projects/beta",
      status: "running",
      windowId: 10,
    });
    expect(sessions[1]?.current).toBeUndefined();
    expect(sessions[2]).toMatchObject({
      provider: "agy",
      id: "pid:704",
      title: "fresh (new session)",
      cwd: "/home/u/Projects/fresh",
      status: "idle",
      windowId: 10,
    });

    // Check formatted view lines through SessionsIntegration
    const first = sessions[0];
    expect(first).toBeDefined();
    expect(formatSessionLine(provider.kind, first as NonNullable<typeof first>)).toBe(
      'agy session: "Big Data Assignment Setup" [idle] [current] in /home/u/Projects/alpha',
    );

    const registry = new SessionRegistry([provider], new FuzzySessionMatcher(0.4));
    const view = new SessionsIntegration(registry);
    const described = await view.describe({
      windows: [kittyWin],
      focused: undefined,
      signal: signal(),
    });
    expect(described.get(10)).toHaveLength(3);

    // Switching by spoken description focuses kitty tab 12, pane 102, and WM window 10
    const { desktop, calls: wmCalls } = fakeDesktop();
    const matched = await registry.switchTo(
      { query: "refactor voice pipeline", app: "agy" },
      { desktop, windows: [kittyWin], signal: signal(), notify: () => {} },
    );
    expect(matched.id).toBe(UUID_B);
    expect(calls).toEqual([
      "focus-tab:/run/user/1000/kitty-500:12",
      "focus-window:/run/user/1000/kitty-500:102",
    ]);
    expect(wmCalls).toEqual(["wm: [con_id=10] focus"]);
  });

  it("falls back to -r UUID and finds agy even when a child tool is in front", async () => {
    const kittyWin = windowInfo({
      id: 20,
      app: "kitty",
      title: "agy",
      workspace: "7",
      pid: 900,
      focused: true,
    });
    const { remote } = fakeKittyRemote({
      "/run/user/1000/kitty-900": [
        {
          id: 2,
          is_focused: true,
          tabs: [
            {
              id: 21,
              title: "agy",
              is_active: true,
              windows: [
                {
                  id: 201,
                  title: "agy",
                  pid: 910,
                  cwd: "/home/u/Projects/voxwm",
                  is_active: true,
                  at_prompt: false,
                  foreground_processes: [
                    { pid: 911, cmdline: ["bash"] },
                    { pid: 912, cmdline: ["agy", "-r", UUID_A] },
                    { pid: 913, cmdline: ["rg", "foo"] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const provider = new AgyCliProvider(
      new KittyHelper(remote, 0),
      { conversationIdForPid: async () => undefined },
      {
        summaries: async (ids) =>
          new Map(
            ids.map((id) => [
              id,
              {
                conversation_id: id,
                title: "Resumed Session",
                preview: "",
                workspace_uris: '["file:///home/u/Projects/voxwm"]',
                status: "CASCADE_RUN_STATUS_RUNNING",
                source: "",
                project_id: "",
                not_fully_idle: 1,
                last_modified_time: "2026-12-20 12:00:00+00:00",
              },
            ]),
          ),
      },
    );
    const sessions = await provider.sessions({ windows: [kittyWin], signal: signal() });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: UUID_A,
      title: "Resumed Session",
      status: "running",
      current: true,
      windowId: 20,
    });
  });

  it("returns empty when kitty helper is disabled", async () => {
    const provider = new AgyCliProvider(
      undefined,
      { conversationIdForPid: async () => undefined },
      { summaries: async () => new Map() },
    );
    expect(await provider.sessions({ windows: [], signal: signal() })).toEqual([]);
  });
});
