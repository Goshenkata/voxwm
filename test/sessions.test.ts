import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Executor } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import type { Plan, Step } from "../src/actions/schema.ts";
import {
  KittyHelper,
  KittyIntegration,
  type KittyOsWindow,
  type KittyRemote,
  locatePidsInKitty,
} from "../src/integrations/kitty.ts";
import { DesktopView } from "../src/integrations/view.ts";
import { toUtterance } from "../src/intent/normalize.ts";
import { BUILTIN_RULES, RuleResolver } from "../src/intent/rules.ts";
import {
  CLAUDE_DESKTOP_APP,
  ClaudeCodeProvider,
  type ClaudeSessionRecord,
  FileClaudeSessionSource,
  type ProcessInspector,
  parseProcStart,
} from "../src/sessions/claude.ts";
import { ClaudeDesktopProvider } from "../src/sessions/claude-desktop.ts";
import { formatSessionLine, SessionsIntegration } from "../src/sessions/integration.ts";
import {
  ChainSessionMatcher,
  cleanSessionQuery,
  EmbeddingSessionMatcher,
  FuzzySessionMatcher,
  matchesProvider,
  SessionRegistry,
} from "../src/sessions/registry.ts";
import type { AgentSession, SessionProvider } from "../src/sessions/types.ts";
import type { Embedder } from "../src/util/match.ts";
import {
  agentSession,
  fakeApps,
  fakeBrowser,
  fakeDesktop,
  fakeSessions,
  resolveContext,
  SESSIONS,
  WORKSPACES,
  windowInfo,
} from "./helpers.ts";

const signal = () => new AbortController().signal;

describe("proc stat parsing", () => {
  it("extracts field 22 (starttime) even when comm holds spaces and parens", () => {
    const fieldsAfterComm = [
      "S",
      "1",
      "2",
      "3",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "20",
      "0",
      "1",
      "0",
      "126015",
      "999",
    ];
    expect(parseProcStart(`205440 (claude) ${fieldsAfterComm.join(" ")}`)).toBe("126015");
    expect(parseProcStart(`205440 (my (weird) proc) ${fieldsAfterComm.join(" ")}`)).toBe("126015");
  });

  it("treats zombies and malformed stat lines as dead", () => {
    const zombie = `100 (claude) Z ${"0 ".repeat(18)}126015`;
    expect(parseProcStart(zombie)).toBeUndefined();
    expect(parseProcStart("bad line")).toBeUndefined();
  });
});

describe("FileClaudeSessionSource", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("reads valid .json files, filters dead/recycled PIDs, and ignores .key files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-claude-"));
    dirs.push(dir);
    await writeFile(
      join(dir, "100.json"),
      JSON.stringify({
        pid: 100,
        sessionId: "cli-1",
        cwd: "/tmp/alpha",
        name: "Alpha task",
        nameSource: "user",
        status: "idle",
        updatedAt: 200,
        procStart: "5001",
        entrypoint: "cli",
        messagingSocketPath: "/tmp/never-connect.sock",
      }),
    );
    await writeFile(
      join(dir, "101.json"),
      JSON.stringify({
        pid: 101,
        sessionId: "desktop-1",
        cwd: "/tmp/beta",
        name: "Desktop chat",
        status: "busy",
        updatedAt: 300,
        procStart: "5002",
        entrypoint: "claude-desktop",
        hostSessionId: "local_abc",
      }),
    );
    await writeFile(
      join(dir, "102.json"),
      JSON.stringify({ pid: 102, sessionId: "dead-1", cwd: "/tmp", procStart: "5003" }),
    );
    await writeFile(
      join(dir, "103.json"),
      JSON.stringify({ pid: 103, sessionId: "reused-1", cwd: "/tmp", procStart: "old-start" }),
    );
    await writeFile(join(dir, "broken.json"), "{not json");
    await writeFile(join(dir, "invalid.json"), JSON.stringify({ pid: -5 }));
    await writeFile(join(dir, "100.key"), "SUPER-SECRET-KEY");

    const live: Record<number, string> = { 100: "5001", 101: "5002", 103: "new-start" };
    const inspector: ProcessInspector = {
      isAlive: async (pid, procStart) => {
        const start = live[pid];
        return start !== undefined && (procStart === undefined || start === procStart);
      },
    };
    const records = await new FileClaudeSessionSource(dir, inspector).records(signal());
    expect(records.map((r) => r.sessionId)).toEqual(["desktop-1", "cli-1"]);
    expect(records[0]).toMatchObject({
      pid: 101,
      name: "Desktop chat",
      status: "busy",
      entrypoint: "claude-desktop",
      hostSessionId: "local_abc",
    });
    expect(records[1]).toMatchObject({
      pid: 100,
      name: "Alpha task",
      cwd: "/tmp/alpha",
      entrypoint: "cli",
    });
  });

  it("returns empty when the sessions directory does not exist", async () => {
    const records = await new FileClaudeSessionSource("/nonexistent-voxwm-claude-dir").records(
      signal(),
    );
    expect(records).toEqual([]);
  });
});

describe("shared kitty helper and caching", () => {
  const kittyOs: KittyOsWindow = {
    id: 1,
    tabs: [
      {
        id: 10,
        title: "claude",
        is_active: true,
        windows: [
          {
            id: 101,
            title: "claude",
            pid: 500,
            is_active: true,
            foreground_processes: [{ pid: 2001, cmdline: ["claude"] }],
          },
        ],
      },
      {
        id: 20,
        title: "claude",
        is_active: false,
        windows: [
          { id: 201, title: "bash", pid: 600, is_active: true },
          {
            id: 202,
            title: "claude",
            pid: 2002,
            is_active: false,
            foreground_processes: [{ pid: 2002, cmdline: ["claude"] }],
          },
        ],
      },
    ],
  };

  const kittyWindow = windowInfo({ id: 50, app: "kitty", title: "claude", pid: 400 });

  it("locates PIDs across active and inactive kitty tabs and split panes", () => {
    const found = locatePidsInKitty(
      new Set([2001, 2002, 9999]),
      [kittyWindow],
      [{ socket: "/run/kitty-400", pid: 400, osWindows: [kittyOs] }],
    );
    expect(
      [...found.entries()].map(([pid, loc]) => [pid, loc.windowId, loc.tab.id, loc.pane.id]),
    ).toEqual([
      [2001, 50, 10, 101],
      [2002, 50, 20, 202],
    ]);
  });

  it("memoizes kitten @ ls across KittyIntegration and terminal session providers in one view", async () => {
    let listCalls = 0;
    const remote: KittyRemote = {
      sockets: async () => ["/run/kitty-400"],
      pid: async () => 400,
      list: async () => {
        listCalls++;
        return [kittyOs];
      },
      text: async () => "",
      focusWindow: async () => {},
      focusTab: async () => {},
    };
    const helper = new KittyHelper(remote, 300);
    const provider = new ClaudeCodeProvider(
      {
        records: async () => [
          { pid: 2001, sessionId: "s1", name: "Voice", cwd: "/tmp/a", entrypoint: "cli" },
        ],
      },
      helper,
    );
    const registry = new SessionRegistry([provider], new FuzzySessionMatcher(0.4));
    const view = new DesktopView([
      new KittyIntegration(remote, {}, helper),
      new SessionsIntegration(registry),
    ]);
    await view.describe(
      { windows: [kittyWindow], workspaces: WORKSPACES, focused: kittyWindow },
      signal(),
    );
    expect(listCalls).toBe(1);
  });

  it("invalidates in-flight kitty cache when focus() runs", async () => {
    let listCalls = 0;
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const remote: KittyRemote = {
      sockets: async () => ["/run/kitty-400"],
      pid: async () => 400,
      list: async () => {
        listCalls++;
        if (listCalls === 1) await first;
        return [kittyOs];
      },
      text: async () => "",
      focusWindow: async () => {},
      focusTab: async () => {},
    };
    const helper = new KittyHelper(remote, 300);
    const pending = helper.instances(signal());
    const loc = locatePidsInKitty(
      new Set([2002]),
      [kittyWindow],
      [{ socket: "/run/kitty-400", pid: 400, osWindows: [kittyOs] }],
    ).get(2002);
    if (!loc) throw new Error("expected kitty location");
    await helper.focus(loc, fakeDesktop([kittyWindow]).desktop, [kittyWindow], signal());
    releaseFirst();
    await pending;
    // The pre-focus in-flight fetch must not have populated the cache.
    await helper.instances(signal());
    expect(listCalls).toBe(2);
  });
});

describe("Claude providers and generic SessionsIntegration view lines", () => {
  const kittyOs: KittyOsWindow = {
    id: 1,
    tabs: [
      {
        id: 10,
        title: "claude",
        is_active: true,
        windows: [
          {
            id: 101,
            title: "claude",
            pid: 500,
            is_active: true,
            foreground_processes: [{ pid: 2001, cmdline: ["claude"] }],
          },
        ],
      },
      {
        id: 20,
        title: "claude",
        is_active: false,
        windows: [
          {
            id: 202,
            title: "claude",
            pid: 2002,
            is_active: true,
            foreground_processes: [{ pid: 2002, cmdline: ["claude"] }],
          },
        ],
      },
    ],
  };

  const records: ClaudeSessionRecord[] = [
    {
      pid: 2001,
      sessionId: "s1",
      name: "Open source Linux voice dictation",
      cwd: join(homedir(), ".pi"),
      status: "idle",
      entrypoint: "cli",
    },
    {
      pid: 2002,
      sessionId: "s2",
      name: "Database migration",
      cwd: "/tmp/db",
      status: "busy",
      entrypoint: "cli",
    },
    {
      pid: 3001,
      sessionId: "s3",
      name: "Desktop architecture review",
      cwd: join(homedir(), "Projects"),
      status: "busy",
      entrypoint: "claude-desktop",
      hostSessionId: "local_1",
    },
    {
      pid: 9999,
      sessionId: "s4",
      name: "Orphan terminal session",
      cwd: "/tmp/orphan",
      status: "idle",
      entrypoint: "cli",
    },
  ];

  const kittyWindow = windowInfo({ id: 50, app: "kitty", title: "claude", pid: 400 });
  const desktopWindow = windowInfo({
    id: 60,
    app: CLAUDE_DESKTOP_APP,
    title: "Claude",
    focused: true,
  });

  it("renders view lines under kitty and Claude Desktop windows and respects perProvider cap", async () => {
    const remote: KittyRemote = {
      sockets: async () => ["/run/kitty-400"],
      pid: async () => 400,
      list: async () => [kittyOs],
      text: async () => "",
      focusWindow: async () => {},
      focusTab: async () => {},
    };
    const source = { records: async () => records };
    const desktopStore = { sessions: async () => [] };
    const opener = { open: async () => {} };
    const registry = new SessionRegistry(
      [
        new ClaudeCodeProvider(source, new KittyHelper(remote)),
        new ClaudeDesktopProvider(desktopStore, source, opener),
      ],
      new FuzzySessionMatcher(0.4),
    );
    const lines = await new SessionsIntegration(registry).describe({
      windows: [kittyWindow, desktopWindow],
      focused: desktopWindow,
      signal: signal(),
    });
    expect(lines.get(50)).toEqual([
      'claude session: "Open source Linux voice dictation" [idle] [current] in ~/.pi',
      'claude session: "Database migration" [busy] in /tmp/db',
    ]);
    expect(lines.get(60)).toEqual([
      'claude session: "Desktop architecture review" [busy] in ~/Projects',
    ]);

    const capped = await new SessionsIntegration(registry, { perProvider: 1 }).describe({
      windows: [kittyWindow, desktopWindow],
      focused: desktopWindow,
      signal: signal(),
    });
    expect(capped.get(50)).toHaveLength(1);
    expect(capped.get(60)).toHaveLength(1);
  });

  it("lists sessions that read the same only once", async () => {
    const provider = { id: "claude", kind: "claude session" };
    const same = (id: string) => ({
      provider,
      session: agentSession({
        provider: "claude",
        id,
        title: "Untitled",
        cwd: "/tmp/x",
        windowId: 60,
      }),
    });
    const services = {
      list: async () => [same("a"), same("b"), same("c")],
    } as unknown as ConstructorParameters<typeof SessionsIntegration>[0];
    const lines = await new SessionsIntegration(services).describe({
      windows: [desktopWindow],
      focused: desktopWindow,
      signal: signal(),
    });
    expect(lines.get(60)).toEqual(['claude session: "Untitled" [idle] in /tmp/x']);
  });

  it("formats generic provider kinds cleanly", () => {
    expect(
      formatSessionLine(
        "antigravity conversation",
        agentSession({
          provider: "antigravity",
          id: "c1",
          title: "Refactor matcher",
          status: "busy",
          current: true,
          cwd: "/tmp/repo",
        }),
      ),
    ).toBe('antigravity conversation: "Refactor matcher" [busy] [current] in /tmp/repo');
  });
});

describe("SessionRegistry with multiple providers", () => {
  function provider(
    id: string,
    kind: string,
    items: readonly AgentSession[],
    aliases?: readonly string[],
  ) {
    const focused: string[] = [];
    const p: SessionProvider = {
      id,
      kind,
      ...(aliases ? { aliases } : {}),
      sessions: async () => items,
      focus: async (s) => void focused.push(`${id}/${s.id}`),
    };
    return { provider: p, focused };
  }

  it("narrows matches by explicit app or trailing provider words", async () => {
    const claude = provider(
      "claude-code",
      "claude session",
      [agentSession({ provider: "claude-code", id: "c1", title: "Auth refactor", windowId: 1 })],
      ["claude", "claude code"],
    );
    const agy = provider(
      "antigravity",
      "antigravity conversation",
      [agentSession({ provider: "antigravity", id: "a1", title: "Auth refactor", windowId: 2 })],
      ["agy"],
    );
    const registry = new SessionRegistry(
      [claude.provider, agy.provider],
      new FuzzySessionMatcher(0.4),
    );
    const windows = [
      windowInfo({ id: 1, app: "kitty", workspace: "1" }),
      windowInfo({ id: 2, app: "antigravity", workspace: "2" }),
    ];

    expect(matchesProvider(agy.provider, "antigravity")).toBe(true);
    expect(matchesProvider(agy.provider, "claude")).toBe(false);

    const byApp = await registry.find(
      { query: "auth refactor", app: "antigravity" },
      { windows, signal: signal() },
    );
    expect(byApp?.session.id).toBe("a1");

    const bySuffix = await registry.find(
      { query: "auth refactor antigravity" },
      { windows, signal: signal() },
    );
    expect(bySuffix?.session.id).toBe("a1");

    const byClaude = await registry.find(
      { query: "auth refactor", app: "claude" },
      { windows, signal: signal() },
    );
    expect(byClaude?.session.id).toBe("c1");
  });

  it("ignores a failing provider and returns sessions from healthy providers", async () => {
    const broken: SessionProvider = {
      id: "broken",
      kind: "broken session",
      sessions: async () => {
        throw new Error("socket gone");
      },
      focus: async () => {},
    };
    const healthy = provider("gemini-cli", "gemini session", [
      agentSession({ provider: "gemini-cli", id: "g1", title: "SQLite indexing", windowId: 1 }),
    ]);
    const registry = new SessionRegistry([broken, healthy.provider], new FuzzySessionMatcher(0.4));
    const list = await registry.list({ windows: [], signal: signal() });
    expect(list.map((e) => e.session.id)).toEqual(["g1"]);
  });

  it("skips a hung provider that ignores AbortSignal once timeoutMs elapses", async () => {
    const hung: SessionProvider = {
      id: "hung",
      kind: "hung session",
      sessions: () => new Promise(() => {}),
      focus: async () => {},
    };
    const healthy = provider("gemini-cli", "gemini session", [
      agentSession({ provider: "gemini-cli", id: "g1", title: "Fast session", windowId: 1 }),
    ]);
    const registry = new SessionRegistry([hung, healthy.provider], new FuzzySessionMatcher(0.4), {
      timeoutMs: 30,
    });
    const list = await registry.list({ windows: [], signal: signal() });
    expect(list.map((e) => e.session.id)).toEqual(["g1"]);
  });

  it("resolves duplicate titles across providers by focus and current workspace preference", async () => {
    const claude = provider("claude-code", "claude session", [
      agentSession({
        provider: "claude-code",
        id: "c-dup",
        title: "Database migration",
        cwd: "/tmp/a",
        windowId: 10,
      }),
    ]);
    const agy = provider("antigravity", "antigravity conversation", [
      agentSession({
        provider: "antigravity",
        id: "a-dup",
        title: "Database migration",
        cwd: "/tmp/b",
        windowId: 20,
      }),
    ]);
    const registry = new SessionRegistry(
      [claude.provider, agy.provider],
      new FuzzySessionMatcher(0.4),
    );

    // Antigravity window is on the current workspace (workspace 2, next to focused Firefox).
    const ws2Current = [
      windowInfo({ id: 5, app: "firefox", workspace: "2", focused: true }),
      windowInfo({ id: 10, app: "kitty", workspace: "1" }),
      windowInfo({ id: 20, app: "antigravity", workspace: "2" }),
    ];
    expect(
      (
        await registry.find(
          { query: "database migration" },
          { windows: ws2Current, signal: signal() },
        )
      )?.session.id,
    ).toBe("a-dup");

    // Claude window is focused on workspace 1: now Claude wins.
    const ws1Focused = [
      windowInfo({ id: 10, app: "kitty", workspace: "1", focused: true }),
      windowInfo({ id: 20, app: "antigravity", workspace: "1" }),
    ];
    expect(
      (
        await registry.find(
          { query: "database migration" },
          { windows: ws1Focused, signal: signal() },
        )
      )?.session.id,
    ).toBe("c-dup");
  });
});

describe("session matching (fuzzy + embedding)", () => {
  const sessions: AgentSession[] = [
    agentSession({
      id: "voice",
      title: "Open source Linux voice dictation",
      cwd: "/home/u/Projects/voxwm",
    }),
    agentSession({
      id: "db",
      title: "Postgres schema refactor",
      cwd: "/home/u/Projects/billing-api",
    }),
  ];
  const fuzzy = new FuzzySessionMatcher(0.4);

  it.each([
    ["the voice dictation session", "voice dictation"],
    ["my billing conversation", "billing"],
    ["the design chat", "design"],
    ["conversation about the database", "database"],
    ["session voxwm", "voxwm"],
    ["session", ""],
  ])("cleanSessionQuery(%j) = %j", (raw, expected) => {
    expect(cleanSessionQuery(raw)).toBe(expected);
  });

  it("matches by title first and by cwd as a weaker field", async () => {
    expect((await fuzzy.find("voice dictation", sessions))?.id).toBe("voice");
    expect((await fuzzy.find("billing-api", sessions))?.id).toBe("db");
    expect(await fuzzy.find("weather forecast", sessions)).toBeUndefined();

    const competing = [
      agentSession({ id: "by-cwd", title: "Unrelated notes", cwd: "/tmp/billing" }),
      agentSession({ id: "by-title", title: "Billing bugs", cwd: "/tmp/misc" }),
    ];
    expect((await fuzzy.find("billing", competing))?.id).toBe("by-title");
  });

  it("chains fuzzy then semantic embeddings (with fake embedder) and breaks duplicate ties", async () => {
    let embedCalls = 0;
    const vectors: Record<string, number[]> = {
      "query: speech recognition": [1, 0, 0],
      "voice dictation": [0.95, 0.05, 0],
      "Postgres schema": [0.05, 0.95, 0],
      "query: database": [0, 1, 0],
      "query: unrelated": [-1, 0, 0],
    };
    const embedder: Embedder = {
      embed: async (_model, input) => {
        embedCalls++;
        return input.map(
          (text) => Object.entries(vectors).find(([key]) => text.includes(key))?.[1] ?? [0, 0, 1],
        );
      },
    };
    const embedding = new EmbeddingSessionMatcher(embedder, {
      model: "embeddinggemma",
      minSimilarity: 0.5,
      minMargin: 0.1,
      timeoutMs: 1_000,
    });
    const chain = new ChainSessionMatcher([fuzzy, embedding]);

    expect((await chain.find("postgres", sessions, signal()))?.id).toBe("db");
    expect(embedCalls).toBe(0);

    expect((await chain.find("speech recognition", sessions, signal()))?.id).toBe("voice");
    expect((await chain.find("database", sessions, signal()))?.id).toBe("db");
    expect(embedCalls).toBe(2);

    expect(await chain.find("unrelated", sessions, signal())).toBeUndefined();

    // Duplicate titles in embeddings break tie when preference distinguishes them.
    const dupes = [
      agentSession({ provider: "a", id: "d1", title: "Postgres schema refactor", cwd: "/tmp/1" }),
      agentSession({ provider: "b", id: "d2", title: "Postgres schema refactor", cwd: "/tmp/2" }),
      agentSession({ provider: "a", id: "other", title: "Open source Linux voice dictation" }),
    ];
    expect(
      (await embedding.find("database", dupes, signal(), (s) => (s.id === "d2" ? 4 : 0)))?.id,
    ).toBe("d2");

    // When minMargin is smaller than tie slack, a clear winner is not rejected on equal preference.
    const tight = new EmbeddingSessionMatcher(
      {
        embed: async (_m, input) =>
          input.map((t) =>
            t.includes("query:") ? [1, 0] : t.includes("Winner") ? [0.9, 0.4359] : [0.885, 0.4656],
          ),
      },
      { model: "m", minSimilarity: 0.5, minMargin: 0.01, timeoutMs: 1_000 },
    );
    const items = [
      agentSession({ id: "w", title: "Winner" }),
      agentSession({ id: "r", title: "Runner" }),
    ];
    expect((await tight.find("test", items, signal(), () => 0))?.id).toBe("w");
  });
});

describe("session-switch rule", () => {
  const resolver = new RuleResolver(BUILTIN_RULES);
  const windows = [windowInfo({ id: 1, app: "kitty", title: "claude", focused: true })];

  async function resolve(raw: string, sessions = fakeSessions(SESSIONS).sessions) {
    const intent = await resolver.resolve(
      toUtterance(raw),
      resolveContext(windows, fakeApps().apps, fakeBrowser().browser, sessions),
    );
    return intent?.kind === "plan" ? intent.plan.steps : undefined;
  }

  it.each<[string, Step[]]>([
    [
      "Go to the voice dictation session.",
      [{ action: "switch_session", session: "voice dictation" }],
    ],
    ["switch to the database conversation", [{ action: "switch_session", session: "database" }]],
    ["go to my database chat", [{ action: "switch_session", session: "database" }]],
    ["go to session voice dictation", [{ action: "switch_session", session: "voice dictation" }]],
    [
      "switch to the claude session about the database",
      [{ action: "switch_session", session: "database", app: "claude" }],
    ],
    [
      "go to the database claude session",
      [{ action: "switch_session", session: "database claude" }],
    ],
  ])("%j → %j", async (raw, expected) => {
    expect(await resolve(raw)).toEqual(expected);
  });

  it.each([
    "go to the weather session",
    "switch to conversation banana",
    "go to the claude session",
    "show my claude sessions",
  ])("%j does not trigger the rule", async (raw) => {
    expect(await resolve(raw)).toBeUndefined();
  });
});

describe("switch_session handler", () => {
  const cliRecord: ClaudeSessionRecord = {
    pid: 2002,
    sessionId: "db",
    name: "Database migration",
    cwd: "/tmp/db",
    entrypoint: "cli",
  };
  const desktopRecord: ClaudeSessionRecord = {
    pid: 3001,
    sessionId: "desk",
    name: "Design review",
    cwd: "/tmp/design",
    entrypoint: "claude-desktop",
    hostSessionId: "local_1",
  };

  function setup(options: { tabActive: boolean; paneActive: boolean; kittyFocused?: boolean }) {
    const kittyCalls: string[] = [];
    const osWindow: KittyOsWindow = {
      id: 1,
      tabs: [
        {
          id: 10,
          title: "shell",
          is_active: !options.tabActive,
          windows: [{ id: 101, title: "shell", pid: 500, is_active: true }],
        },
        {
          id: 20,
          title: "claude",
          is_active: options.tabActive,
          windows: [
            {
              id: 202,
              title: "claude",
              pid: 600,
              is_active: options.paneActive,
              foreground_processes: [{ pid: 2002, cmdline: ["claude"] }],
            },
          ],
        },
      ],
    };
    const kitty: KittyRemote = {
      sockets: async () => ["/run/kitty-400"],
      pid: async () => 400,
      list: async () => [osWindow],
      text: async () => "",
      focusTab: async (socket, tab) => void kittyCalls.push(`focus-tab ${tab} (${socket})`),
      focusWindow: async (socket, win) => void kittyCalls.push(`focus-window ${win} (${socket})`),
    };
    const windows = [
      windowInfo({ id: 5, app: "firefox", title: "GitHub", focused: !options.kittyFocused }),
      windowInfo({
        id: 6,
        app: "kitty",
        title: options.tabActive ? "claude" : "shell",
        pid: 400,
        focused: options.kittyFocused ?? false,
      }),
      windowInfo({ id: 7, app: CLAUDE_DESKTOP_APP, title: "Claude" }),
    ];
    const { desktop, calls: wmCalls } = fakeDesktop(windows);
    const notes: string[] = [];
    const openedUrls: string[] = [];
    const source = { records: async () => [cliRecord, desktopRecord] };
    const desktopStore = { sessions: async () => [] };
    const opener = {
      open: async (url: string) => {
        openedUrls.push(url);
      },
    };
    const sessions = new SessionRegistry(
      [
        new ClaudeCodeProvider(source, new KittyHelper(kitty)),
        new ClaudeDesktopProvider(desktopStore, source, opener),
      ],
      new FuzzySessionMatcher(0.4),
    );
    const executor = new Executor({
      desktop,
      apps: fakeApps().apps,
      locator: { locate: async () => undefined },
      browser: fakeBrowser().browser,
      sessions,
      handlers: actionHandlers,
      policy: { confirm: "never", terminals: ["kitty"] },
      confirm: async () => true,
      notify: (title, body) => notes.push(`${title}: ${body}`),
    });
    const run = (step: Step) =>
      executor.execute({ steps: [step], origin: "rule", request: "test" } as Plan, signal());
    return { run, wmCalls, kittyCalls, notes, openedUrls };
  }

  it("focuses the inactive kitty tab, pane, and OS window for a CLI session", async () => {
    const { run, wmCalls, kittyCalls } = setup({ tabActive: false, paneActive: false });
    await run({ action: "switch_session", session: "database" });
    expect(kittyCalls).toEqual([
      "focus-tab 20 (/run/kitty-400)",
      "focus-window 202 (/run/kitty-400)",
    ]);
    expect(wmCalls).toEqual(["wm: [con_id=6] focus"]);
  });

  it("focuses only the split pane when the tab is already active", async () => {
    const { run, wmCalls, kittyCalls } = setup({ tabActive: true, paneActive: false });
    await run({ action: "switch_session", session: "database" });
    expect(kittyCalls).toEqual(["focus-window 202 (/run/kitty-400)"]);
    expect(wmCalls).toEqual(["wm: [con_id=6] focus"]);
  });

  it("skips kitty focus commands when the session tab and pane are already active", async () => {
    const { run, wmCalls, kittyCalls } = setup({ tabActive: true, paneActive: true });
    await run({ action: "switch_session", session: "database" });
    expect(kittyCalls).toEqual([]);
    expect(wmCalls).toEqual(["wm: [con_id=6] focus"]);
  });

  it("opens Claude Desktop deep link and focuses the window for a Desktop-app session", async () => {
    const { run, wmCalls, kittyCalls, openedUrls } = setup({ tabActive: true, paneActive: true });
    await run({ action: "switch_session", session: "design review" });
    expect(kittyCalls).toEqual([]);
    expect(openedUrls).toEqual(["claude://code/continue?session=local_1&source=gnome_search"]);
    expect(wmCalls).toEqual(["wm: [con_id=7] focus"]);
  });

  it("throws clearly when no session matches (including app when narrowed)", async () => {
    const { run } = setup({ tabActive: true, paneActive: true });
    await expect(run({ action: "switch_session", session: "nonexistent" })).rejects.toThrow(
      /no session matches/,
    );
    await expect(
      run({ action: "switch_session", session: "nonexistent", app: "claude" }),
    ).rejects.toThrow(/no claude session matches/);
  });
});
