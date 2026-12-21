import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCombo } from "../src/actions/keys.ts";
import { CancelledError } from "../src/core/types.ts";
import { findWindow } from "../src/intent/windows.ts";
import {
  type AntigravityConversation,
  type AntigravityConversationSource,
  AntigravityDesktopProvider,
  DEFAULT_ANTIGRAVITY_APPS,
  findAntigravityWindow,
  matchesTruncatedWindowTitle,
  SqliteAntigravityConversationSource,
} from "../src/sessions/antigravity.ts";
import type { AntigravitySummaryRow } from "../src/sessions/antigravity-db.ts";
import { SessionsIntegration } from "../src/sessions/integration.ts";
import { FuzzySessionMatcher, SessionRegistry } from "../src/sessions/registry.ts";
import type { SessionFocusContext } from "../src/sessions/types.ts";
import { fakeDesktop, windowInfo } from "./helpers.ts";

const signal = () => new AbortController().signal;

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";
const UUID_4 = "44444444-4444-4444-8444-444444444444";
const UUID_5 = "55555555-5555-4555-8555-555555555555";
const UUID_6 = "66666666-6666-4666-8666-666666666666";

type SeedRow = Partial<
  AntigravitySummaryRow & {
    killed?: number;
    parent_conversation_id?: string;
  }
>;

function createSummaryDb(dbPath: string, rows: readonly SeedRow[]): void {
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
        row.conversation_id ?? UUID_1,
        row.title ?? "",
        row.preview ?? "",
        row.workspace_uris ?? "",
        row.status ?? "",
        row.source ?? "CORTEX_TRAJECTORY_SOURCE_IDE",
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

function fakeSource(items: readonly AntigravityConversation[]): {
  source: AntigravityConversationSource;
  calls: number[];
} {
  const calls: number[] = [];
  const source: AntigravityConversationSource = {
    conversations: async (limit) => {
      calls.push(limit);
      return items.slice(0, limit);
    },
  };
  return { source, calls };
}

function focusContext(
  windows: ReturnType<typeof windowInfo>[],
  abortSignal: AbortSignal = signal(),
  options: { readonly switchToOnReturn?: string | readonly (string | undefined)[] } = {},
) {
  let currentWindows = windows.map((w) => ({ ...w }));
  const { desktop, calls } = fakeDesktop(currentWindows);
  const basePress = desktop.keyboard.press.bind(desktop.keyboard);
  let returnCount = 0;
  const targets =
    options.switchToOnReturn === undefined
      ? undefined
      : Array.isArray(options.switchToOnReturn)
        ? options.switchToOnReturn
        : [options.switchToOnReturn];
  desktop.wm.windows = async () => currentWindows;
  desktop.keyboard.press = async (combos, sig) => {
    await basePress(combos, sig);
    if (targets && combos.some((c) => c.key === "Return")) {
      const nextTitle = targets[Math.min(returnCount, targets.length - 1)];
      returnCount++;
      if (nextTitle !== undefined) {
        currentWindows = currentWindows.map((w) =>
          w.app.toLowerCase().includes("antigravity") ? { ...w, title: nextTitle } : w,
        );
      }
    }
  };
  const notifications: string[] = [];
  const context: SessionFocusContext = {
    desktop,
    windows: currentWindows,
    signal: abortSignal,
    notify: (title, body) => void notifications.push(`${title}: ${body}`),
  };
  return { context, calls, notifications };
}

describe("SqliteAntigravityConversationSource", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-ag-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads WAL DB, filters killed/subagent/CLI rows, and orders by last_modified_time DESC", async () => {
    const dir = await makeTempDir();
    createSummaryDb(join(dir, "conversation_summaries.db"), [
      {
        conversation_id: UUID_1,
        title: "Older conversation",
        workspace_uris: '["file:///home/u/Projects/voxwm"]',
        status: "CASCADE_RUN_STATUS_IDLE",
        last_modified_time: "2026-12-20 10:00:00+00:00",
      },
      {
        conversation_id: UUID_2,
        title: "Newest running chat",
        workspace_uris: '["file:///home/u/Projects/ledger"]',
        status: "CASCADE_RUN_STATUS_RUNNING",
        last_modified_time: "2026-12-20 12:00:00+00:00",
      },
      {
        conversation_id: UUID_3,
        title: "Killed conversation",
        killed: 1,
        last_modified_time: "2026-12-20 13:00:00+00:00",
      },
      {
        conversation_id: UUID_4,
        title: "Subagent conversation",
        parent_conversation_id: UUID_2,
        last_modified_time: "2026-12-20 13:00:00+00:00",
      },
      {
        conversation_id: UUID_5,
        title: "CLI agy conversation",
        source: "CORTEX_TRAJECTORY_SOURCE_CLI",
        last_modified_time: "2026-12-20 13:00:00+00:00",
      },
      {
        conversation_id: UUID_6,
        title: "",
        preview: "First line of preview\nsecond line",
        not_fully_idle: 1,
        last_modified_time: "2026-12-20 11:00:00+00:00",
      },
    ]);

    const source = new SqliteAntigravityConversationSource(dir);
    const items = await source.conversations(8, signal());

    expect(items).toEqual([
      {
        id: UUID_2,
        title: "Newest running chat",
        cwd: "/home/u/Projects/ledger",
        status: "running",
        lastModifiedTime: "2026-12-20 12:00:00+00:00",
      },
      {
        id: UUID_6,
        title: "First line of preview",
        status: "running",
        lastModifiedTime: "2026-12-20 11:00:00+00:00",
      },
      {
        id: UUID_1,
        title: "Older conversation",
        cwd: "/home/u/Projects/voxwm",
        status: "idle",
        lastModifiedTime: "2026-12-20 10:00:00+00:00",
      },
    ]);
  });

  it("skips archived .pbtxt annotations without starving limit and prefers renamed titles", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "annotations"), { recursive: true });

    const rows: SeedRow[] = [];
    for (let i = 0; i < 6; i++) {
      const id = `conv-arch-${i}`;
      rows.push({
        conversation_id: id,
        title: `Archived ${i}`,
        last_modified_time: `2026-12-20 12:0${9 - i}:00+00:00`,
      });
      await writeFile(
        join(dir, "annotations", `${id}.pbtxt`),
        `archived: true\ntitle: "Should be skipped"\n`,
      );
    }
    rows.push(
      {
        conversation_id: UUID_1,
        title: "Original DB title",
        last_modified_time: "2026-12-20 11:00:00+00:00",
      },
      {
        conversation_id: UUID_2,
        title: "Second live chat",
        last_modified_time: "2026-12-20 10:00:00+00:00",
      },
      {
        conversation_id: UUID_3,
        title: "Third live chat",
        last_modified_time: "2026-12-20 09:00:00+00:00",
      },
    );
    await writeFile(
      join(dir, "annotations", `${UUID_1}.pbtxt`),
      `archived: false\ntitle: "Renamed \\"Custom\\" Title"\n`,
    );

    createSummaryDb(join(dir, "conversation_summaries.db"), rows);
    const source = new SqliteAntigravityConversationSource(dir);
    const items = await source.conversations(2, signal());

    expect(items.map((c) => ({ id: c.id, title: c.title }))).toEqual([
      { id: UUID_1, title: 'Renamed "Custom" Title' },
      { id: UUID_2, title: "Second live chat" },
    ]);
  });

  it("falls back to projectsDir/<project_id>.json for cwd and rejects unsafe project IDs", async () => {
    const dir = await makeTempDir();
    const projectsDir = join(dir, "projects");
    await mkdir(projectsDir, { recursive: true });

    await writeFile(
      join(projectsDir, "proj-alpha.json"),
      JSON.stringify({
        projectResources: {
          resources: [{}, { folderUri: "file:///home/u/Projects/My%20Repo" }],
        },
      }),
    );
    await writeFile(join(projectsDir, "proj-bad.json"), "{ not valid json");

    createSummaryDb(join(dir, "conversation_summaries.db"), [
      {
        conversation_id: UUID_1,
        title: "",
        workspace_uris: "",
        project_id: "proj-alpha",
        last_modified_time: "2026-12-20 12:00:00+00:00",
      },
      {
        conversation_id: UUID_2,
        title: "Has workspace_uris",
        workspace_uris: '["file:///home/u/direct"]',
        project_id: "proj-alpha",
        last_modified_time: "2026-12-20 11:00:00+00:00",
      },
      {
        conversation_id: UUID_3,
        title: "Traversal project id",
        workspace_uris: "",
        project_id: "../secret",
        last_modified_time: "2026-12-20 10:00:00+00:00",
      },
      {
        conversation_id: UUID_4,
        title: "Corrupt project file",
        workspace_uris: "",
        project_id: "proj-bad",
        last_modified_time: "2026-12-20 09:00:00+00:00",
      },
    ]);

    const source = new SqliteAntigravityConversationSource(dir, { projectsDir });
    const items = await source.conversations(8, signal());

    expect(items).toEqual([
      {
        id: UUID_1,
        title: "My Repo",
        cwd: "/home/u/Projects/My Repo",
        status: "idle",
        lastModifiedTime: "2026-12-20 12:00:00+00:00",
      },
      {
        id: UUID_2,
        title: "Has workspace_uris",
        cwd: "/home/u/direct",
        status: "idle",
        lastModifiedTime: "2026-12-20 11:00:00+00:00",
      },
      {
        id: UUID_3,
        title: "Traversal project id",
        status: "idle",
        lastModifiedTime: "2026-12-20 10:00:00+00:00",
      },
      {
        id: UUID_4,
        title: "Corrupt project file",
        status: "idle",
        lastModifiedTime: "2026-12-20 09:00:00+00:00",
      },
    ]);
  });

  it("returns empty array when DB is missing or limit <= 0", async () => {
    const dir = await makeTempDir();
    const source = new SqliteAntigravityConversationSource(dir);
    expect(await source.conversations(8, signal())).toEqual([]);
    expect(await source.conversations(0, signal())).toEqual([]);
  });

  it("caches within TTL for equal/smaller limits and refreshes when limit grows", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "conversation_summaries.db");
    createSummaryDb(dbPath, [
      { conversation_id: UUID_1, title: "First", last_modified_time: "2026-12-20 12:00:00+00:00" },
      { conversation_id: UUID_2, title: "Second", last_modified_time: "2026-12-20 11:00:00+00:00" },
      { conversation_id: UUID_3, title: "Third", last_modified_time: "2026-12-20 10:00:00+00:00" },
    ]);

    const source = new SqliteAntigravityConversationSource(dir, { cacheTtlMs: 60_000 });
    const firstBatch = await source.conversations(2, signal());
    expect(firstBatch.map((c) => c.title)).toEqual(["First", "Second"]);

    // Update DB on disk; smaller limit should still hit cache.
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run(
        "Updated First",
        UUID_1,
      );
    } finally {
      db.close();
    }

    const smallerCached = await source.conversations(1, signal());
    expect(smallerCached.map((c) => c.title)).toEqual(["First"]);

    // Requesting a larger limit must not under-fetch from the smaller cache.
    const largerFresh = await source.conversations(3, signal());
    expect(largerFresh.map((c) => c.title)).toEqual(["Updated First", "Second", "Third"]);
  });

  it("rejects immediately when signal is already aborted", async () => {
    const dir = await makeTempDir();
    const source = new SqliteAntigravityConversationSource(dir);
    const controller = new AbortController();
    controller.abort(new Error("aborted"));
    await expect(source.conversations(5, controller.signal)).rejects.toThrow("aborted");
  });
});

describe("findAntigravityWindow", () => {
  it("matches default apps case-insensitively and prefers the focused window", () => {
    const unfocused = windowInfo({ id: 10, app: "Antigravity-App", focused: false });
    const focused = windowInfo({ id: 20, app: "ANTIGRAVITY", focused: true });
    const other = windowInfo({ id: 30, app: "firefox", focused: true });

    expect(DEFAULT_ANTIGRAVITY_APPS).toEqual(["antigravity-app", "antigravity"]);
    expect(findAntigravityWindow([other, unfocused, focused])?.id).toBe(20);
    expect(findAntigravityWindow([other, unfocused])?.id).toBe(10);
    expect(findAntigravityWindow([other])).toBeUndefined();
    expect(findAntigravityWindow([other], ["firefox"])?.id).toBe(30);
  });
});

describe("matchesTruncatedWindowTitle", () => {
  it("rejects empty titles, initial Antigravity title, and overly short prefixes", () => {
    expect(matchesTruncatedWindowTitle("", "Anything")).toBe(false);
    expect(matchesTruncatedWindowTitle("Anything", "")).toBe(false);
    expect(matchesTruncatedWindowTitle("Antigravity", "Antigravity")).toBe(false);
    expect(matchesTruncatedWindowTitle("[prod] Antigravity", "Antigravity")).toBe(false);
    expect(matchesTruncatedWindowTitle("ab...", "abcdef")).toBe(false);
    expect(matchesTruncatedWindowTitle("ab…", "abcdef")).toBe(false);
  });

  it("matches Electron 25-char truncated titles with ASCII ... and Unicode …", () => {
    expect(
      matchesTruncatedWindowTitle(
        "Implement Antigravity Des...",
        "Implement Antigravity Desktop session provider",
      ),
    ).toBe(true);
    expect(
      matchesTruncatedWindowTitle(
        "implement antigravity des…",
        "Implement Antigravity Desktop session provider",
      ),
    ).toBe(true);
    expect(matchesTruncatedWindowTitle("Fix bug - voxwm - Antigra...", "Fix bug")).toBe(true);
    expect(matchesTruncatedWindowTitle("Fix bug - voxwm - Antigra...", "Fix")).toBe(false);
    expect(matchesTruncatedWindowTitle("Fix bug - voxwm - Antigra...", "Fix bugs")).toBe(false);
    expect(matchesTruncatedWindowTitle("Fix bug -...", "Fix bug")).toBe(true);
  });

  it("strips optional [deployment] prefix and handles non-truncated titles", () => {
    expect(
      matchesTruncatedWindowTitle(
        "[staging] Voice dictation - voxwm - Antigravity",
        "Voice dictation",
      ),
    ).toBe(true);
    expect(
      matchesTruncatedWindowTitle("[local] Voice dictati...", "Voice dictation refactor"),
    ).toBe(true);
    expect(matchesTruncatedWindowTitle("Voice dictation", "voice dictation")).toBe(true);
    expect(matchesTruncatedWindowTitle("Voice dictation - voxwm", "Voice")).toBe(false);
  });
});

describe("AntigravityDesktopProvider", () => {
  const sampleConversations: AntigravityConversation[] = [
    {
      id: UUID_1,
      title: "Implement Antigravity Desktop provider",
      cwd: "/home/u/Projects/voxwm",
      status: "running",
      lastModifiedTime: "2026-12-20 12:00:00+00:00",
    },
    {
      id: UUID_2,
      title: "Database schema migration",
      cwd: "/home/u/Projects/ledger",
      status: "idle",
      lastModifiedTime: "2026-12-20 11:00:00+00:00",
    },
  ];

  it("returns empty without querying source when no Antigravity window exists", async () => {
    const { source, calls } = fakeSource(sampleConversations);
    const provider = new AntigravityDesktopProvider(source);
    const windows = [windowInfo({ id: 1, app: "kitty", title: "zsh", focused: true })];

    expect(await provider.sessions({ windows, signal: signal() })).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("lists sessions and marks a unique title match as current & unambiguous", async () => {
    const { source, calls } = fakeSource(sampleConversations);
    const provider = new AntigravityDesktopProvider(source, { limit: 5 });
    const windows = [
      windowInfo({
        id: 42,
        app: "antigravity-app",
        title: "Implement Antigravity Des...",
        focused: true,
      }),
    ];

    const sessions = await provider.sessions({ windows, signal: signal() });
    expect(calls).toEqual([5]);
    expect(sessions).toEqual([
      {
        provider: "antigravity-desktop",
        id: UUID_1,
        title: "Implement Antigravity Desktop provider",
        cwd: "/home/u/Projects/voxwm",
        status: "running",
        current: true,
        windowId: 42,
        meta: { unambiguousCurrent: true },
      },
      {
        provider: "antigravity-desktop",
        id: UUID_2,
        title: "Database schema migration",
        cwd: "/home/u/Projects/ledger",
        status: "idle",
        windowId: 42,
        meta: { unambiguousCurrent: false },
      },
    ]);
  });

  it("marks only the first ambiguous prefix match as current, with unambiguousCurrent=false", async () => {
    const ambiguous: AntigravityConversation[] = [
      {
        id: UUID_1,
        title: "Implement Antigravity Desktop provider v1",
        status: "idle",
        lastModifiedTime: "2026-12-20 12:00:00+00:00",
      },
      {
        id: UUID_2,
        title: "Implement Antigravity Desktop provider v2",
        status: "idle",
        lastModifiedTime: "2026-12-20 11:00:00+00:00",
      },
    ];
    const { source } = fakeSource(ambiguous);
    const provider = new AntigravityDesktopProvider(source);
    const windows = [
      windowInfo({
        id: 42,
        app: "antigravity",
        title: "Implement Antigravity Des...",
        focused: true,
      }),
    ];

    const sessions = await provider.sessions({ windows, signal: signal() });
    expect(sessions[0]?.current).toBe(true);
    expect(sessions[0]?.meta).toEqual({ unambiguousCurrent: false });
    expect(sessions[1]?.current).toBeUndefined();
    expect(sessions[1]?.meta).toEqual({ unambiguousCurrent: false });
  });

  it("focuses an unfocused window, waits focusDelayMs, and drives the picker sequence", async () => {
    const slept: number[] = [];
    const { source } = fakeSource(sampleConversations);
    const customPicker = parseCombo("ctrl+p") ?? { modifiers: ["ctrl"], key: "p" };
    const provider = new AntigravityDesktopProvider(source, {
      pickerKey: customPicker,
      focusDelayMs: 80,
      pickerDelayMs: 200,
      pickerSubmitDelayMs: 120,
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const windows = [
      windowInfo({
        id: 42,
        app: "antigravity-app",
        title: "Implement Antigravity Des...",
        focused: false,
      }),
    ];
    const sessions = await provider.sessions({ windows, signal: signal() });
    const target = sessions[1];
    expect(target).toBeDefined();
    if (!target) return;

    const { context, calls } = focusContext(windows, signal(), {
      switchToOnReturn: "Database schema migration - ledger - Antigravity",
    });
    await provider.focus(target, context);

    expect(calls).toEqual([
      "wm: [con_id=42] focus",
      "key: ctrl+p",
      "type: Database schema migration",
      "key: Return",
    ]);
    expect(slept).toEqual([80, 200, 120]);
  });

  it("skips WM focus and focusDelayMs when window is already focused", async () => {
    const slept: number[] = [];
    const { source } = fakeSource(sampleConversations);
    const provider = new AntigravityDesktopProvider(source, {
      sleep: async (ms) => {
        slept.push(ms);
      },
    });
    const windows = [
      windowInfo({
        id: 42,
        app: "antigravity-app",
        title: "Implement Antigravity Des...",
        focused: true,
      }),
    ];
    const sessions = await provider.sessions({ windows, signal: signal() });
    const target = sessions[1];
    expect(target).toBeDefined();
    if (!target) return;

    const { context, calls } = focusContext(windows, signal(), {
      switchToOnReturn: "Database schema migration - ledger - Antigravity",
    });
    await provider.focus(target, context);

    expect(calls).toEqual(["key: ctrl+k", "type: Database schema migration", "key: Return"]);
    expect(slept).toEqual([400, 450]);
  });

  it("retries once after Escape when the first picker attempt does not change the window title", async () => {
    const { source } = fakeSource(sampleConversations);
    const provider = new AntigravityDesktopProvider(source, {
      verifyTimeoutMs: 200,
      sleep: async () => {},
    });
    const windows = [
      windowInfo({
        id: 42,
        app: "antigravity-app",
        title: "Antigravity",
        focused: true,
      }),
    ];
    const sessions = await provider.sessions({ windows, signal: signal() });
    const target = sessions[1];
    expect(target).toBeDefined();
    if (!target) return;

    const { context, calls } = focusContext(windows, signal(), {
      switchToOnReturn: [undefined, "Database schema migration - ledger - Antigravity"],
    });
    await provider.focus(target, context);

    expect(calls).toEqual([
      "key: ctrl+k",
      "type: Database schema migration",
      "key: Return",
      "key: Escape",
      "key: ctrl+k",
      "type: Database schema migration",
      "key: Return",
    ]);
  });

  it("throws clearly and dismisses the picker when the window title never switches", async () => {
    const { source } = fakeSource(sampleConversations);
    const provider = new AntigravityDesktopProvider(source, {
      verifyTimeoutMs: 200,
      sleep: async () => {},
    });
    const windows = [
      windowInfo({
        id: 42,
        app: "antigravity-app",
        title: "Antigravity",
        focused: true,
      }),
    ];
    const sessions = await provider.sessions({ windows, signal: signal() });
    const target = sessions[1];
    expect(target).toBeDefined();
    if (!target) return;

    const { context, calls } = focusContext(windows);
    await expect(provider.focus(target, context)).rejects.toThrow(
      'Antigravity did not switch to "Database schema migration" (still showing "Antigravity")',
    );
    expect(calls.at(-1)).toBe("key: Escape");
  });

  it("skips picker for unambiguous current session (still focusing window if unfocused)", async () => {
    const sleep = vi.fn(async () => {});
    const { source } = fakeSource(sampleConversations);
    const provider = new AntigravityDesktopProvider(source, { sleep });

    const focusedWindows = [
      windowInfo({
        id: 42,
        app: "antigravity-app",
        title: "Implement Antigravity Des...",
        focused: true,
      }),
    ];
    const [current] = await provider.sessions({ windows: focusedWindows, signal: signal() });
    expect(current).toBeDefined();
    if (!current) return;

    const focusedRun = focusContext(focusedWindows);
    await provider.focus(current, focusedRun.context);
    expect(focusedRun.calls).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();

    const unfocusedWindows = [
      windowInfo({
        id: 42,
        app: "antigravity-app",
        title: "Implement Antigravity Des...",
        focused: false,
      }),
    ];
    const unfocusedRun = focusContext(unfocusedWindows);
    await provider.focus(current, unfocusedRun.context);
    expect(unfocusedRun.calls).toEqual(["wm: [con_id=42] focus"]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("still uses the picker when current match is ambiguous", async () => {
    const ambiguous: AntigravityConversation[] = [
      {
        id: UUID_1,
        title: "Implement Antigravity Desktop provider v1",
        status: "idle",
        lastModifiedTime: "2026-12-20 12:00:00+00:00",
      },
      {
        id: UUID_2,
        title: "Implement Antigravity Desktop provider v2",
        status: "idle",
        lastModifiedTime: "2026-12-20 11:00:00+00:00",
      },
    ];
    const { source } = fakeSource(ambiguous);
    const provider = new AntigravityDesktopProvider(source, {
      sleep: async () => {},
    });
    const windows = [
      windowInfo({
        id: 42,
        app: "antigravity-app",
        title: "Implement Antigravity Des...",
        focused: true,
      }),
    ];
    const [first] = await provider.sessions({ windows, signal: signal() });
    expect(first?.current).toBe(true);
    if (!first) return;

    const { context, calls } = focusContext(windows);
    await provider.focus(first, context);
    expect(calls).toEqual([
      "key: ctrl+k",
      "type: Implement Antigravity Desktop provider v1",
      "key: Return",
    ]);
  });

  it("throws when Antigravity window is missing during focus", async () => {
    const { source } = fakeSource(sampleConversations);
    const provider = new AntigravityDesktopProvider(source);
    const { context } = focusContext([windowInfo({ id: 1, app: "kitty", focused: true })]);

    await expect(
      provider.focus(
        {
          provider: provider.id,
          id: UUID_1,
          title: "Database schema migration",
        },
        context,
      ),
    ).rejects.toThrow('Antigravity window not found for "Database schema migration"');
  });

  it("aborts default sleep with CancelledError when signal fires", async () => {
    const { source } = fakeSource(sampleConversations);
    const provider = new AntigravityDesktopProvider(source, {
      focusDelayMs: 5_000,
      pickerDelayMs: 5_000,
      pickerSubmitDelayMs: 5_000,
    });
    const windows = [
      windowInfo({
        id: 42,
        app: "antigravity-app",
        title: "Antigravity",
        focused: true,
      }),
    ];
    const sessions = await provider.sessions({ windows, signal: signal() });
    const target = sessions[0];
    expect(target).toBeDefined();
    if (!target) return;

    const controller = new AbortController();
    const { context, calls } = focusContext(windows, controller.signal);

    const promise = provider.focus(target, context);
    controller.abort();

    await expect(promise).rejects.toBeInstanceOf(CancelledError);
    expect(calls).toEqual(["key: ctrl+k"]);
  });
});

describe("SessionRegistry and SessionsIntegration with AntigravityDesktopProvider", () => {
  it("resolves aliases, switches via registry, and formats view lines under the window", async () => {
    const { source } = fakeSource([
      {
        id: UUID_1,
        title: "Refactor audio segmenter",
        cwd: "/tmp/voxwm",
        status: "running",
        lastModifiedTime: "2026-12-20 12:00:00+00:00",
      },
      {
        id: UUID_2,
        title: "Plan release notes",
        cwd: "/tmp/docs",
        status: "idle",
        lastModifiedTime: "2026-12-20 11:00:00+00:00",
      },
    ]);
    const provider = new AntigravityDesktopProvider(source, {
      sleep: async () => {},
    });
    const registry = new SessionRegistry([provider], new FuzzySessionMatcher(0.4));
    const integration = new SessionsIntegration(registry);

    const windows = [
      windowInfo({
        id: 77,
        app: "antigravity-app",
        title: "Refactor audio segmenter - voxwm - Antigravity",
        focused: true,
      }),
    ];

    const view = await integration.describe({
      windows,
      focused: windows[0],
      signal: signal(),
    });
    expect(view.get(77)).toEqual([
      'antigravity conversation: "Refactor audio segmenter" [running] [current] in /tmp/voxwm',
      'antigravity conversation: "Plan release notes" [idle] in /tmp/docs',
    ]);

    const found = await registry.find(
      { query: "release notes", app: "antigravity desktop" },
      { windows, signal: signal() },
    );
    expect(found?.session.id).toBe(UUID_2);

    const hyphenFound = await registry.find(
      { query: "release notes", app: "anti-gravity" },
      { windows, signal: signal() },
    );
    expect(hyphenFound?.session.id).toBe(UUID_2);

    const { context, calls } = focusContext(windows, signal(), {
      switchToOnReturn: "Plan release notes - docs - Antigravity",
    });
    const switched = await registry.switchTo({ query: "release notes antigravity" }, context);
    expect(switched.id).toBe(UUID_2);
    expect(calls).toEqual(["key: ctrl+k", "type: Plan release notes", "key: Return"]);
  });

  it("matches Whisper hyphenated anti-gravity to antigravity-app regardless of window title", () => {
    const win = windowInfo({
      id: 49,
      app: "antigravity-app",
      title: "Lab 06 IP and B Tensor De...",
      workspace: "2",
    });
    expect(findWindow("anti-gravity", [win])?.id).toBe(49);
    expect(findWindow("anti gravity", [win])?.id).toBe(49);
    expect(findWindow("antigravity", [win])?.id).toBe(49);
    expect(findWindow("this is a whole sentence about anti gravity", [win])).toBeUndefined();
    const shortApp = windowInfo({ id: 50, app: "st", title: "shell", workspace: "1" });
    expect(findWindow("its top", [shortApp])).toBeUndefined();
  });
});
