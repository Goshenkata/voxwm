import { mkdir, mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_DESKTOP_APP,
  type ClaudeSessionRecord,
  type ClaudeSessionSource,
} from "../src/sessions/claude.ts";
import {
  CLAUDE_LOCAL_SESSION_ID_RE,
  type ClaudeDesktopLocalRecord,
  type ClaudeDesktopOpener,
  ClaudeDesktopProvider,
  type ClaudeDesktopStore,
  claudeDesktopContinueUrl,
  FileClaudeDesktopStore,
  matchesClaudeDesktopTitle,
} from "../src/sessions/claude-desktop.ts";
import { SessionsIntegration } from "../src/sessions/integration.ts";
import { FuzzySessionMatcher, SessionRegistry } from "../src/sessions/registry.ts";
import type { SessionFocusContext } from "../src/sessions/types.ts";
import { fakeDesktop, windowInfo } from "./helpers.ts";

const signal = () => new AbortController().signal;

const ACCOUNT_1 = "11111111-1111-4111-8111-111111111111";
const ORG_1 = "22222222-2222-4222-8222-222222222222";
const ACCOUNT_2 = "33333333-3333-4333-8333-333333333333";
const ORG_2 = "44444444-4444-4444-8444-444444444444";

const LOCAL_1 = "local_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LOCAL_2 = "local_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const LOCAL_3 = "local_cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const LOCAL_4 = "local_dddddddd-dddd-4ddd-8ddd-dddddddddddd";

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, JSON.stringify(value), "utf8");
}

function fakeStore(records: readonly ClaudeDesktopLocalRecord[]) {
  let calls = 0;
  const store: ClaudeDesktopStore = {
    sessions: async () => {
      calls++;
      return records;
    },
  };
  return { store, getCalls: () => calls };
}

function fakeLiveSource(records: readonly ClaudeSessionRecord[] = []) {
  let calls = 0;
  const source: ClaudeSessionSource = {
    records: async () => {
      calls++;
      return records;
    },
  };
  return { source, getCalls: () => calls };
}

function fakeOpener() {
  const urls: string[] = [];
  const opener: ClaudeDesktopOpener = {
    open: async (url) => {
      urls.push(url);
    },
  };
  return { opener, urls };
}

function focusContext(
  windows: ReturnType<typeof windowInfo>[],
  abortSignal: AbortSignal = signal(),
) {
  const { desktop, calls } = fakeDesktop(windows);
  const notifications: string[] = [];
  const context: SessionFocusContext = {
    desktop,
    windows,
    signal: abortSignal,
    notify: (title, body) => void notifications.push(`${title}: ${body}`),
  };
  return { context, calls, notifications };
}

describe("FileClaudeDesktopStore", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-cd-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("discovers sessions via os-entry-points.json, prefers originCwd over worktree cwd, and sorts by lastActivityAt DESC", async () => {
    const configDir = await makeTempDir();
    const sessionDir = join(configDir, "claude-code-sessions", ACCOUNT_1, ORG_1);
    await mkdir(sessionDir, { recursive: true });
    await writeJson(join(configDir, "os-entry-points.json"), {
      enabled: true,
      account: ACCOUNT_1,
      org: ORG_1,
      dataDir: configDir,
    });

    await writeJson(join(sessionDir, `${LOCAL_1}.json`), {
      sessionId: LOCAL_1,
      cliSessionId: "cli-uuid-1",
      title: "Worktree feature branch",
      originCwd: "/home/u/Projects/voxwm",
      cwd: "/home/u/Projects/voxwm/.claude/worktrees/feat",
      isArchived: false,
      isStarred: true,
      lastActivityAt: 1_000,
      lastFocusedAt: 900,
      recordKind: "ccd",
    });
    await writeJson(join(sessionDir, `${LOCAL_2}.json`), {
      sessionId: LOCAL_2,
      title: "   ",
      cwd: "/home/u/Projects/ledger",
      isArchived: false,
      lastActivityAt: 2_000,
    });

    const store = new FileClaudeDesktopStore(configDir);
    const records = await store.sessions(signal());

    expect(records).toEqual([
      {
        sessionId: LOCAL_2,
        title: "Untitled session",
        cwd: "/home/u/Projects/ledger",
        pinned: false,
        lastActivityAt: 2_000,
      },
      {
        sessionId: LOCAL_1,
        cliSessionId: "cli-uuid-1",
        title: "Worktree feature branch",
        cwd: "/home/u/Projects/voxwm",
        pinned: true,
        lastActivityAt: 1_000,
        lastFocusedAt: 900,
      },
    ]);
  });

  it("honors custom dataDir in os-entry-points.json and falls back to configDir if dataDir is missing", async () => {
    const configDir = await makeTempDir();
    const dataDir = await makeTempDir();
    const externalSessionDir = join(dataDir, "claude-code-sessions", ACCOUNT_1, ORG_1);
    await mkdir(externalSessionDir, { recursive: true });
    await writeJson(join(configDir, "os-entry-points.json"), {
      account: ACCOUNT_1,
      org: ORG_1,
      dataDir,
    });
    await writeJson(join(externalSessionDir, `${LOCAL_1}.json`), {
      sessionId: LOCAL_1,
      title: "External dataDir session",
      lastActivityAt: 500,
    });

    const store = new FileClaudeDesktopStore(configDir);
    expect((await store.sessions(signal())).map((r) => r.title)).toEqual([
      "External dataDir session",
    ]);

    // If dataDir points to a nonexistent path, fall back to configDir.
    const localSessionDir = join(configDir, "claude-code-sessions", ACCOUNT_1, ORG_1);
    await mkdir(localSessionDir, { recursive: true });
    await writeJson(join(configDir, "os-entry-points.json"), {
      account: ACCOUNT_1,
      org: ORG_1,
      dataDir: join(configDir, "does-not-exist"),
    });
    await writeJson(join(localSessionDir, `${LOCAL_2}.json`), {
      sessionId: LOCAL_2,
      title: "Fallback configDir session",
      lastActivityAt: 600,
    });

    expect((await store.sessions(signal())).map((r) => r.title)).toEqual([
      "Fallback configDir session",
    ]);
  });

  it("falls back to UUID directory scan without reading config.json and deduplicates sessionId", async () => {
    const configDir = await makeTempDir();
    // Place sensitive files that must never be needed or read.
    await writeFile(join(configDir, "config.json"), "{invalid-json-never-read", "utf8");
    await writeFile(join(configDir, "Cookies"), "secret", "utf8");

    const dir1 = join(configDir, "claude-code-sessions", ACCOUNT_1, ORG_1);
    const dir2 = join(configDir, "claude-code-sessions", ACCOUNT_2, ORG_2);
    const badDir = join(configDir, "claude-code-sessions", "not-a-uuid", ORG_1);
    await mkdir(dir1, { recursive: true });
    await mkdir(dir2, { recursive: true });
    await mkdir(badDir, { recursive: true });

    await writeJson(join(dir1, `${LOCAL_1}.json`), {
      sessionId: LOCAL_1,
      title: "Older duplicate",
      lastActivityAt: 100,
    });
    await writeJson(join(dir2, `${LOCAL_1}.json`), {
      sessionId: LOCAL_1,
      title: "Newer duplicate",
      lastActivityAt: 300,
    });
    await writeJson(join(dir2, `${LOCAL_2}.json`), {
      sessionId: LOCAL_2,
      title: "Second org session",
      lastActivityAt: 200,
    });
    await writeJson(join(badDir, `${LOCAL_3}.json`), {
      sessionId: LOCAL_3,
      title: "Ignored non-UUID folder",
      lastActivityAt: 999,
    });

    const store = new FileClaudeDesktopStore(configDir);
    const records = await store.sessions(signal());
    expect(records.map((r) => ({ id: r.sessionId, title: r.title }))).toEqual([
      { id: LOCAL_1, title: "Newer duplicate" },
      { id: LOCAL_2, title: "Second org session" },
    ]);
  });

  it("skips archived-sessions.idx entries and isArchived: true records", async () => {
    const configDir = await makeTempDir();
    const sessionDir = join(configDir, "claude-code-sessions", ACCOUNT_1, ORG_1);
    await mkdir(sessionDir, { recursive: true });
    await writeJson(join(sessionDir, "archived-sessions.idx"), {
      v: 1,
      archived: [LOCAL_1],
    });
    // Even if the file itself does not say isArchived, archived-sessions.idx fast-skips it.
    await writeJson(join(sessionDir, `${LOCAL_1}.json`), {
      sessionId: LOCAL_1,
      title: "Skipped by idx",
      isArchived: false,
      lastActivityAt: 300,
    });
    // Not in idx, but marked isArchived: true in the record itself.
    await writeJson(join(sessionDir, `${LOCAL_2}.json`), {
      sessionId: LOCAL_2,
      title: "Skipped by record flag",
      isArchived: true,
      lastActivityAt: 200,
    });
    await writeJson(join(sessionDir, `${LOCAL_3}.json`), {
      sessionId: LOCAL_3,
      title: "Active session",
      isArchived: false,
      lastActivityAt: 100,
    });

    const store = new FileClaudeDesktopStore(configDir);
    const records = await store.sessions(signal());
    expect(records.map((r) => r.sessionId)).toEqual([LOCAL_3]);
  });

  it("applies exact non-ccd filter (recordKind, processName, sourceSessionDir)", async () => {
    const configDir = await makeTempDir();
    const sessionDir = join(configDir, "claude-code-sessions", ACCOUNT_1, ORG_1);
    await mkdir(sessionDir, { recursive: true });

    // Explicit recordKind === "ccd": included (even if processName were present).
    await writeJson(join(sessionDir, "local_1.json"), {
      sessionId: "local_1",
      title: "Explicit ccd",
      recordKind: "ccd",
      processName: "ignored-because-recordKind-is-ccd",
      lastActivityAt: 500,
    });
    // Explicit recordKind !== "ccd": excluded.
    await writeJson(join(sessionDir, "local_2.json"), {
      sessionId: "local_2",
      title: "Non-ccd recordKind",
      recordKind: "cowork",
      lastActivityAt: 400,
    });
    // Explicit recordKind: null: key exists and !== "ccd", so excluded.
    await writeJson(join(sessionDir, "local_3.json"), {
      sessionId: "local_3",
      title: "Null recordKind",
      recordKind: null,
      lastActivityAt: 350,
    });
    // Missing recordKind + string processName: excluded.
    await writeJson(join(sessionDir, "local_4.json"), {
      sessionId: "local_4",
      title: "Has processName",
      processName: "claude-agent",
      lastActivityAt: 300,
    });
    // Missing recordKind + string sourceSessionDir: excluded.
    await writeJson(join(sessionDir, "local_5.json"), {
      sessionId: "local_5",
      title: "Has sourceSessionDir",
      sourceSessionDir: "/tmp/source",
      lastActivityAt: 200,
    });
    // Missing recordKind + neither processName nor sourceSessionDir is a string: included.
    await writeJson(join(sessionDir, "local_6.json"), {
      sessionId: "local_6",
      title: "Legacy ccd without recordKind",
      processName: null,
      lastActivityAt: 100,
    });

    const store = new FileClaudeDesktopStore(configDir);
    const records = await store.sessions(signal());
    expect(records.map((r) => ({ id: r.sessionId, title: r.title }))).toEqual([
      { id: "local_1", title: "Explicit ccd" },
      { id: "local_6", title: "Legacy ccd without recordKind" },
    ]);
  });

  it("ignores corrupt files, bad IDs, non-local files, oversized files (>10 MiB), and falls back to mtimeMs", async () => {
    const configDir = await makeTempDir();
    const sessionDir = join(configDir, "claude-code-sessions", ACCOUNT_1, ORG_1);
    await mkdir(sessionDir, { recursive: true });

    await writeFile(join(sessionDir, "archived-sessions.idx"), "{not-json", "utf8");
    await writeFile(join(sessionDir, "local_corrupt.json"), "{broken", "utf8");
    await writeJson(join(sessionDir, "local_badid.json"), {
      sessionId: "not_local_id",
      title: "Invalid ID",
    });
    await writeJson(join(sessionDir, "other_file.json"), {
      sessionId: LOCAL_4,
      title: "Wrong filename prefix",
    });
    await writeFile(join(sessionDir, "local_secret.key"), "SECRET", "utf8");

    // Sparse file > 10 MiB (fast on Linux, zero disk blocks allocated).
    const hugePath = join(sessionDir, "local_huge.json");
    await writeFile(hugePath, "", "utf8");
    await truncate(hugePath, 10 * 1024 * 1024 + 1);

    // Valid file without lastActivityAt -> falls back to stat.mtimeMs.
    await writeJson(join(sessionDir, `${LOCAL_1}.json`), {
      sessionId: LOCAL_1,
      title: "Uses mtimeMs",
    });

    const store = new FileClaudeDesktopStore(configDir);
    const records = await store.sessions(signal());
    expect(records).toHaveLength(1);
    expect(records[0]?.sessionId).toBe(LOCAL_1);
    expect(records[0]?.title).toBe("Uses mtimeMs");
    expect(records[0]?.lastActivityAt).toBeGreaterThan(0);
  });

  it("returns empty array when configDir does not exist", async () => {
    const store = new FileClaudeDesktopStore("/nonexistent-voxwm-claude-desktop-dir");
    expect(await store.sessions(signal())).toEqual([]);
  });

  it("caches within TTL and races caller AbortSignal against shared in-flight load", async () => {
    const configDir = await makeTempDir();
    const sessionDir = join(configDir, "claude-code-sessions", ACCOUNT_1, ORG_1);
    await mkdir(sessionDir, { recursive: true });
    await writeJson(join(sessionDir, `${LOCAL_1}.json`), {
      sessionId: LOCAL_1,
      title: "Original title",
      lastActivityAt: 1_000,
    });

    const store = new FileClaudeDesktopStore(configDir, { cacheTtlMs: 60_000 });
    const first = await store.sessions(signal());
    expect(first.map((r) => r.title)).toEqual(["Original title"]);

    // Modify file on disk; TTL cache should still return the cached snapshot.
    await writeJson(join(sessionDir, `${LOCAL_1}.json`), {
      sessionId: LOCAL_1,
      title: "Updated title",
      lastActivityAt: 2_000,
    });
    const second = await store.sessions(signal());
    expect(second.map((r) => r.title)).toEqual(["Original title"]);

    // Already-aborted caller rejects immediately.
    const alreadyAborted = new AbortController();
    alreadyAborted.abort(new Error("already aborted"));
    await expect(store.sessions(alreadyAborted.signal)).rejects.toThrow("already aborted");

    // Racing abort on a fresh store with an in-flight load: aborting caller A rejects A
    // immediately while caller B still receives the loaded records.
    const freshStore = new FileClaudeDesktopStore(configDir, { cacheTtlMs: 60_000 });
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const promiseA = freshStore.sessions(controllerA.signal);
    const promiseB = freshStore.sessions(controllerB.signal);
    controllerA.abort(new Error("caller A cancelled"));

    await expect(promiseA).rejects.toThrow("caller A cancelled");
    const resultB = await promiseB;
    expect(resultB.map((r) => r.title)).toEqual(["Updated title"]);
  });
});

describe("claudeDesktopContinueUrl and matchesClaudeDesktopTitle", () => {
  it("validates local_* IDs and builds the gnome_search deep link", () => {
    expect(CLAUDE_LOCAL_SESSION_ID_RE.test(LOCAL_1)).toBe(true);
    expect(claudeDesktopContinueUrl(LOCAL_1)).toBe(
      `claude://code/continue?session=${LOCAL_1}&source=gnome_search`,
    );
    expect(() => claudeDesktopContinueUrl("not-a-local-id")).toThrow(
      /invalid Claude Desktop session id/,
    );
    expect(() => claudeDesktopContinueUrl("local_../escape")).toThrow(
      /invalid Claude Desktop session id/,
    );
    expect(() => claudeDesktopContinueUrl("local_")).toThrow(/invalid Claude Desktop session id/);
  });

  it("matches Claude Desktop window titles and rejects bare Claude or empty titles", () => {
    expect(matchesClaudeDesktopTitle("Voice dictation — Claude", "Voice dictation")).toBe(true);
    expect(matchesClaudeDesktopTitle("Voice dictation - Claude", "voice dictation")).toBe(true);
    expect(matchesClaudeDesktopTitle("Voice dictation – claude", "Voice dictation")).toBe(true);
    expect(matchesClaudeDesktopTitle("Voice dictation", "Voice dictation")).toBe(true);

    expect(matchesClaudeDesktopTitle("Claude", "Claude")).toBe(false);
    expect(matchesClaudeDesktopTitle("  claude  ", "claude")).toBe(false);
    expect(matchesClaudeDesktopTitle(" — Claude", "Untitled session")).toBe(false);
    expect(matchesClaudeDesktopTitle("", "Voice dictation")).toBe(false);
    expect(matchesClaudeDesktopTitle("Other chat — Claude", "Voice dictation")).toBe(false);
  });
});

describe("ClaudeDesktopProvider", () => {
  const desktopWin = (overrides: Partial<ReturnType<typeof windowInfo>> = {}) =>
    windowInfo({
      id: 60,
      app: CLAUDE_DESKTOP_APP,
      title: "Claude",
      focused: true,
      ...overrides,
    });

  it("returns empty with zero I/O when no Claude Desktop window is open", async () => {
    const store = fakeStore([
      { sessionId: LOCAL_1, title: "Local chat", pinned: false, lastActivityAt: 100 },
    ]);
    const live = fakeLiveSource([
      {
        pid: 100,
        sessionId: "cli-1",
        cwd: "/tmp/a",
        entrypoint: "claude-desktop",
        hostSessionId: LOCAL_1,
        status: "busy",
      },
    ]);
    const { opener } = fakeOpener();
    const provider = new ClaudeDesktopProvider(store.store, live.source, opener);

    const sessions = await provider.sessions({
      windows: [windowInfo({ id: 1, app: "kitty", title: "zsh", focused: true })],
      signal: signal(),
    });
    expect(sessions).toEqual([]);
    expect(store.getCalls()).toBe(0);
    expect(live.getCalls()).toBe(0);
  });

  it("sorts running sessions before dormant ones, overlays live status without duplicating, and includes unflushed live sessions", async () => {
    const localRecords: ClaudeDesktopLocalRecord[] = [
      {
        sessionId: LOCAL_1,
        cliSessionId: "cli-1",
        title: "Dormant newest",
        cwd: "/home/u/Projects/dormant",
        pinned: false,
        lastActivityAt: 9_000,
      },
      {
        sessionId: LOCAL_2,
        cliSessionId: "cli-2",
        title: "Running idle by hostSessionId",
        cwd: "/home/u/Projects/voxwm",
        pinned: false,
        lastActivityAt: 1_000,
      },
      {
        sessionId: LOCAL_3,
        cliSessionId: "cli-3",
        title: "Running busy by cliSessionId fallback",
        cwd: "/home/u/Projects/ledger",
        pinned: false,
        lastActivityAt: 2_000,
      },
    ];
    const liveRecords: ClaudeSessionRecord[] = [
      // CLI record must be ignored by ClaudeDesktopProvider.
      {
        pid: 100,
        sessionId: "cli-only",
        cwd: "/tmp/cli",
        name: "Terminal session",
        status: "busy",
        updatedAt: 99_999,
        entrypoint: "cli",
      },
      {
        pid: 200,
        sessionId: "cli-2",
        cwd: "/home/u/Projects/voxwm/.claude/worktrees/w1",
        name: "Running idle by hostSessionId",
        status: "idle",
        updatedAt: 5_000,
        entrypoint: "claude-desktop",
        hostSessionId: LOCAL_2,
      },
      // Matches LOCAL_3 via cliSessionId fallback (no hostSessionId).
      {
        pid: 201,
        sessionId: "cli-3",
        cwd: "/home/u/Projects/ledger",
        name: "Running busy by cliSessionId fallback",
        status: "busy",
        updatedAt: 7_000,
        entrypoint: "claude-desktop",
      },
      // Brand-new live session not yet flushed to local_*.json.
      {
        pid: 202,
        sessionId: "cli-4",
        cwd: "/home/u/Projects/brand-new",
        name: "Fresh live chat",
        status: "busy",
        updatedAt: 6_000,
        entrypoint: "claude-desktop",
        hostSessionId: LOCAL_4,
      },
    ];

    const provider = new ClaudeDesktopProvider(
      fakeStore(localRecords).store,
      fakeLiveSource(liveRecords).source,
      fakeOpener().opener,
    );
    const sessions = await provider.sessions({
      windows: [desktopWin({ id: 60, title: "Claude" })],
      signal: signal(),
    });

    expect(sessions).toEqual([
      {
        provider: "claude-desktop",
        id: LOCAL_3,
        title: "Running busy by cliSessionId fallback",
        cwd: "/home/u/Projects/ledger",
        status: "busy",
        windowId: 60,
      },
      {
        provider: "claude-desktop",
        id: LOCAL_4,
        title: "Fresh live chat",
        cwd: "/home/u/Projects/brand-new",
        status: "busy",
        windowId: 60,
      },
      {
        provider: "claude-desktop",
        id: LOCAL_2,
        title: "Running idle by hostSessionId",
        cwd: "/home/u/Projects/voxwm",
        status: "idle",
        windowId: 60,
      },
      {
        provider: "claude-desktop",
        id: LOCAL_1,
        title: "Dormant newest",
        cwd: "/home/u/Projects/dormant",
        windowId: 60,
      },
    ]);
  });

  it("caps results to limit and survives liveSource failures gracefully", async () => {
    const localRecords: ClaudeDesktopLocalRecord[] = [
      { sessionId: LOCAL_1, title: "One", pinned: false, lastActivityAt: 300 },
      { sessionId: LOCAL_2, title: "Two", pinned: false, lastActivityAt: 200 },
      { sessionId: LOCAL_3, title: "Three", pinned: false, lastActivityAt: 100 },
    ];
    const failingLive: ClaudeSessionSource = {
      records: async () => {
        throw new Error("live dir unreadable");
      },
    };
    const provider = new ClaudeDesktopProvider(
      fakeStore(localRecords).store,
      failingLive,
      fakeOpener().opener,
      { limit: 2 },
    );

    const sessions = await provider.sessions({
      windows: [desktopWin()],
      signal: signal(),
    });
    expect(sessions.map((s) => s.id)).toEqual([LOCAL_1, LOCAL_2]);
  });

  it("marks [current] from window title first, falling back to highest lastFocusedAt (> 0)", async () => {
    const localRecords: ClaudeDesktopLocalRecord[] = [
      {
        sessionId: LOCAL_1,
        title: "Alpha session",
        pinned: false,
        lastActivityAt: 300,
        lastFocusedAt: 500,
      },
      {
        sessionId: LOCAL_2,
        title: "Beta session",
        pinned: false,
        lastActivityAt: 200,
        lastFocusedAt: 900,
      },
    ];
    const provider = new ClaudeDesktopProvider(
      fakeStore(localRecords).store,
      fakeLiveSource([]).source,
      fakeOpener().opener,
    );

    // Window title explicitly matches Alpha -> Alpha is [current] despite Beta having higher lastFocusedAt.
    const byTitle = await provider.sessions({
      windows: [desktopWin({ title: "Alpha session — Claude" })],
      signal: signal(),
    });
    expect(byTitle.map((s) => ({ id: s.id, current: s.current }))).toEqual([
      { id: LOCAL_1, current: true },
      { id: LOCAL_2, current: undefined },
    ]);

    // Generic "Claude" window title -> falls back to highest lastFocusedAt (Beta).
    const byFocusedAt = await provider.sessions({
      windows: [desktopWin({ title: "Claude" })],
      signal: signal(),
    });
    expect(byFocusedAt.map((s) => ({ id: s.id, current: s.current }))).toEqual([
      { id: LOCAL_1, current: undefined },
      { id: LOCAL_2, current: true },
    ]);
  });

  it("focus() opens deep link and focuses WM window only when unfocused", async () => {
    const { opener, urls } = fakeOpener();
    const provider = new ClaudeDesktopProvider(
      fakeStore([]).store,
      fakeLiveSource([]).source,
      opener,
    );

    // Unfocused window: opens deep link AND runs WM focus.
    const unfocusedWindows = [desktopWin({ id: 60, focused: false })];
    const unfocused = focusContext(unfocusedWindows);
    await provider.focus({ provider: provider.id, id: LOCAL_1, title: "Alpha" }, unfocused.context);
    expect(urls).toEqual([`claude://code/continue?session=${LOCAL_1}&source=gnome_search`]);
    expect(unfocused.calls).toEqual(["wm: [con_id=60] focus"]);

    // Already focused window: opens deep link and skips WM focus.
    urls.length = 0;
    const focusedWindows = [desktopWin({ id: 60, focused: true })];
    const focused = focusContext(focusedWindows);
    await provider.focus({ provider: provider.id, id: LOCAL_2, title: "Beta" }, focused.context);
    expect(urls).toEqual([`claude://code/continue?session=${LOCAL_2}&source=gnome_search`]);
    expect(focused.calls).toEqual([]);
  });

  it("focus() rejects invalid or non-local_* session IDs without calling opener or WM", async () => {
    const open = vi.fn(async () => {});
    const provider = new ClaudeDesktopProvider(fakeStore([]).store, fakeLiveSource([]).source, {
      open,
    });
    const { context, calls } = focusContext([desktopWin({ id: 60, focused: false })]);

    await expect(
      provider.focus(
        { provider: provider.id, id: "cli-uuid-without-local-prefix", title: "Bad" },
        context,
      ),
    ).rejects.toThrow(/invalid Claude Desktop session id/);

    expect(open).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

describe("SessionRegistry and SessionsIntegration with ClaudeDesktopProvider", () => {
  it("lists, formats view lines, matches aliases, and switches sessions end-to-end", async () => {
    const localRecords: ClaudeDesktopLocalRecord[] = [
      {
        sessionId: LOCAL_1,
        cliSessionId: "cli-1",
        title: "Open source Linux voice dictation",
        cwd: "/tmp/voxwm",
        pinned: true,
        lastActivityAt: 2_000,
        lastFocusedAt: 2_000,
      },
      {
        sessionId: LOCAL_2,
        title: "Database schema migration",
        cwd: "/tmp/ledger",
        pinned: false,
        lastActivityAt: 1_000,
      },
    ];
    const liveRecords: ClaudeSessionRecord[] = [
      {
        pid: 4001,
        sessionId: "cli-1",
        cwd: "/tmp/voxwm",
        name: "Open source Linux voice dictation",
        status: "busy",
        updatedAt: 2_500,
        entrypoint: "claude-desktop",
        hostSessionId: LOCAL_1,
      },
    ];
    const { opener, urls } = fakeOpener();
    const provider = new ClaudeDesktopProvider(
      fakeStore(localRecords).store,
      fakeLiveSource(liveRecords).source,
      opener,
    );
    const registry = new SessionRegistry([provider], new FuzzySessionMatcher(0.4));
    const integration = new SessionsIntegration(registry);

    const windows = [
      windowInfo({
        id: 88,
        app: CLAUDE_DESKTOP_APP,
        title: "Open source Linux voice dictation — Claude",
        focused: false,
      }),
      windowInfo({ id: 1, app: "kitty", title: "zsh", focused: true }),
    ];

    const view = await integration.describe({
      windows,
      focused: windows[1],
      signal: signal(),
    });
    expect(view.get(88)).toEqual([
      'claude session: "Open source Linux voice dictation" [busy] [current] in /tmp/voxwm',
      'claude session: "Database schema migration" in /tmp/ledger',
    ]);

    const found = await registry.find(
      { query: "database schema", app: "claude desktop" },
      { windows, signal: signal() },
    );
    expect(found?.session.id).toBe(LOCAL_2);

    const { context, calls } = focusContext(windows);
    const switched = await registry.switchTo({ query: "database schema", app: "claude" }, context);
    expect(switched.id).toBe(LOCAL_2);
    expect(urls).toEqual([`claude://code/continue?session=${LOCAL_2}&source=gnome_search`]);
    expect(calls).toEqual(["wm: [con_id=88] focus"]);
  });
});
