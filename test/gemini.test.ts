import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KittyHelper, type KittyOsWindow, type KittyRemote } from "../src/integrations/kitty.ts";
import {
  FileGeminiSessionStore,
  GeminiCliProvider,
  type GeminiSessionMetadata,
  type GeminiSessionStore,
  geminiSessionRefFromArgs,
  isInteractiveGeminiCmdline,
  LinuxProcessStartInspector,
  type ProcessStartInspector,
  parseGeminiSessionJsonl,
  parseGeminiWindowTitle,
} from "../src/sessions/gemini.ts";
import { formatSessionLine, SessionsIntegration } from "../src/sessions/integration.ts";
import { FuzzySessionMatcher, SessionRegistry } from "../src/sessions/registry.ts";
import { fakeDesktop, windowInfo } from "./helpers.ts";

const signal = () => new AbortController().signal;

const UUID_A = "11111111-2222-3333-4444-555555555555";
const UUID_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const UUID_C = "99999999-8888-7777-6666-555555555555";

function pad80(s: string): string {
  return s.padEnd(80, " ");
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

describe("parseGeminiWindowTitle", () => {
  it("parses all 5 Gemini CLI OSC 0 window title formats with 80-char padding", () => {
    expect(parseGeminiWindowTitle(pad80("◇  Ready (voxwm)"))).toEqual({
      status: "ready",
      context: "voxwm",
    });
    expect(parseGeminiWindowTitle(pad80("◇  Ready"))).toEqual({
      status: "ready",
    });

    expect(parseGeminiWindowTitle(pad80("✦  Working… (voxwm)"))).toEqual({
      status: "working",
      context: "voxwm",
    });
    expect(parseGeminiWindowTitle(pad80("✦  Analyzing auth flow (my-app)"))).toEqual({
      status: "working",
      context: "my-app",
    });
    expect(parseGeminiWindowTitle(pad80("✦  Long thought subject without context"))).toEqual({
      status: "working",
    });

    expect(parseGeminiWindowTitle(pad80("⏲  Working… (voxwm)"))).toEqual({
      status: "working",
      context: "voxwm",
    });
    expect(parseGeminiWindowTitle(pad80("⏲  Working (voxwm)"))).toEqual({
      status: "working",
      context: "voxwm",
    });

    expect(parseGeminiWindowTitle(pad80("✋  Action Required (voxwm)"))).toEqual({
      status: "action required",
      context: "voxwm",
    });
    expect(parseGeminiWindowTitle(pad80("✋  Action Required"))).toEqual({
      status: "action required",
    });

    expect(parseGeminiWindowTitle(pad80("Gemini CLI (voxwm)"))).toEqual({
      status: "ready",
      context: "voxwm",
    });
    expect(parseGeminiWindowTitle(pad80("Gemini CLI"))).toEqual({
      status: "ready",
    });
  });

  it("returns undefined for non-Gemini titles", () => {
    expect(parseGeminiWindowTitle("")).toBeUndefined();
    expect(parseGeminiWindowTitle("   ")).toBeUndefined();
    expect(parseGeminiWindowTitle("vim src/main.ts")).toBeUndefined();
    expect(parseGeminiWindowTitle("bash — ~/Projects/voxwm")).toBeUndefined();
    expect(parseGeminiWindowTitle("Claude Code")).toBeUndefined();
  });
});

describe("isInteractiveGeminiCmdline", () => {
  it("matches direct binary, Node relaunch, bundled script, and npx/pnpx/bunx invocations", () => {
    expect(isInteractiveGeminiCmdline(["gemini"])).toBe(true);
    expect(isInteractiveGeminiCmdline(["/usr/bin/gemini", "--resume", "latest"])).toBe(true);
    expect(isInteractiveGeminiCmdline(["/opt/gemini/gemini", "/opt/gemini/gemini"])).toBe(true);
    expect(isInteractiveGeminiCmdline(["gemini.js"])).toBe(true);

    // Node relaunch with --max-old-space-size and other node flags before script
    expect(
      isInteractiveGeminiCmdline([
        "/usr/bin/node",
        "--max-old-space-size=16384",
        "/usr/lib/node_modules/@google/gemini-cli/dist/index.js",
      ]),
    ).toBe(true);
    expect(
      isInteractiveGeminiCmdline([
        "node",
        "--max-old-space-size=16384",
        "--no-warnings",
        "/home/u/gemini-cli/bundle/gemini.js",
        "-i",
        "fix tests",
      ]),
    ).toBe(true);
    expect(
      isInteractiveGeminiCmdline([
        "node22",
        "-r",
        "dotenv/config",
        "/usr/bin/gemini",
        "--prompt-interactive=hello",
      ]),
    ).toBe(true);
    expect(isInteractiveGeminiCmdline(["nodejs", "/usr/local/lib/gemini-cli/dist/index.js"])).toBe(
      true,
    );

    // npx / pnpx / bunx
    expect(isInteractiveGeminiCmdline(["npx", "@google/gemini-cli"])).toBe(true);
    expect(isInteractiveGeminiCmdline(["npx", "-y", "@google/gemini-cli@latest"])).toBe(true);
    expect(isInteractiveGeminiCmdline(["pnpx", "@google/gemini-cli", "-r", UUID_A])).toBe(true);
    expect(isInteractiveGeminiCmdline(["bunx", "gemini"])).toBe(true);
  });

  it("excludes non-interactive flags and unrelated processes", () => {
    expect(isInteractiveGeminiCmdline(["gemini", "-p", "explain this"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["gemini", "--prompt", "explain this"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["gemini", "--prompt=explain"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["gemini", "-h"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["gemini", "--help"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["gemini", "-v"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["gemini", "--version"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["gemini", "--list-sessions"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["gemini", "--delete-session", "1"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["gemini", "--delete-session=1"])).toBe(false);
    expect(
      isInteractiveGeminiCmdline([
        "/usr/bin/node",
        "--max-old-space-size=16384",
        "/usr/lib/node_modules/@google/gemini-cli/dist/index.js",
        "-p",
        "headless",
      ]),
    ).toBe(false);
    expect(isInteractiveGeminiCmdline(["npx", "@google/gemini-cli", "--list-sessions"])).toBe(
      false,
    );

    // Unrelated commands
    expect(isInteractiveGeminiCmdline([])).toBe(false);
    expect(isInteractiveGeminiCmdline(["node", "server.js"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["node", "-e", "console.log('gemini')"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["npx", "tsx", "index.ts"])).toBe(false);
    expect(isInteractiveGeminiCmdline(["claude"])).toBe(false);
  });
});

describe("geminiSessionRefFromArgs", () => {
  it("extracts -r, --resume, --resume=, --session-id, and --session-id= after binary/script", () => {
    expect(geminiSessionRefFromArgs(["gemini", "-r", UUID_A])).toEqual({ resume: UUID_A });
    expect(geminiSessionRefFromArgs(["gemini", "--resume", "latest"])).toEqual({
      resume: "latest",
    });
    expect(geminiSessionRefFromArgs(["gemini", "--resume=2"])).toEqual({ resume: "2" });
    expect(geminiSessionRefFromArgs(["gemini", "--session-id", UUID_B])).toEqual({
      sessionId: UUID_B,
    });
    expect(geminiSessionRefFromArgs(["gemini", `--session-id=${UUID_B}`])).toEqual({
      sessionId: UUID_B,
    });
    expect(
      geminiSessionRefFromArgs([
        "/usr/bin/node",
        "--max-old-space-size=16384",
        "/usr/lib/node_modules/@google/gemini-cli/dist/index.js",
        "-r",
        "11111111",
      ]),
    ).toEqual({ resume: "11111111" });
    expect(
      geminiSessionRefFromArgs(["npx", "-y", "@google/gemini-cli", `--resume=${UUID_A}`]),
    ).toEqual({ resume: UUID_A });

    // Does not confuse node's `-r` preload flag with gemini's `-r` resume flag
    expect(
      geminiSessionRefFromArgs(["node", "-r", "dotenv/config", "/usr/bin/gemini"]),
    ).toBeUndefined();
    expect(geminiSessionRefFromArgs(["gemini", "--", "-r", UUID_A])).toBeUndefined();
    expect(geminiSessionRefFromArgs(["gemini"])).toBeUndefined();
    expect(geminiSessionRefFromArgs(["node", "app.js", "-r", UUID_A])).toBeUndefined();
  });
});

describe("parseGeminiSessionJsonl", () => {
  it("parses JSONL metadata and applies multiple $set updates where latest wins", () => {
    const jsonl = [
      JSON.stringify({
        sessionId: UUID_A,
        projectHash: "deadbeef",
        startTime: "2026-12-20T10:00:00.000Z",
        lastUpdated: "2026-12-20T10:00:00.000Z",
        kind: "main",
      }),
      JSON.stringify({
        id: "msg-1",
        timestamp: "2026-12-20T10:01:00.000Z",
        type: "user",
        content: "TOP SECRET USER MESSAGE THAT MUST NEVER BE READ",
      }),
      JSON.stringify({
        $set: {
          lastUpdated: "2026-12-20T10:05:00.000Z",
          summary: "Initial summary",
        },
      }),
      JSON.stringify({
        $set: {
          lastUpdated: "2026-12-20T10:10:00.000Z",
          summary: "Refined auth token summary",
        },
      }),
      JSON.stringify({
        $set: {
          lastUpdated: "2026-12-20T10:12:00.000Z",
        },
      }),
    ].join("\n");

    const parsed = parseGeminiSessionJsonl(jsonl, 12345);
    expect(parsed).toEqual({
      sessionId: UUID_A,
      startTimeMs: Date.parse("2026-12-20T10:00:00.000Z"),
      lastUpdatedMs: Date.parse("2026-12-20T10:12:00.000Z"),
      summary: "Refined auth token summary",
    });
  });

  it("NEVER reads message content as title/summary when summary metadata is absent", () => {
    const jsonl = [
      JSON.stringify({
        sessionId: UUID_A,
        startTime: "2026-12-20T10:00:00.000Z",
        lastUpdated: "2026-12-20T10:01:00.000Z",
        kind: "main",
      }),
      JSON.stringify({
        id: "msg-1",
        type: "user",
        content: 'My private prompt with "$set" text inside it',
      }),
      JSON.stringify({
        id: "msg-2",
        type: "gemini",
        content: "Private assistant response",
      }),
    ].join("\n");

    const parsed = parseGeminiSessionJsonl(jsonl, 999);
    expect(parsed).toEqual({
      sessionId: UUID_A,
      startTimeMs: Date.parse("2026-12-20T10:00:00.000Z"),
      lastUpdatedMs: Date.parse("2026-12-20T10:01:00.000Z"),
    });
    expect(parsed?.summary).toBeUndefined();
  });

  it("skips subagent sessions", () => {
    const subagentJsonl = JSON.stringify({
      sessionId: UUID_B,
      startTime: "2026-12-20T10:00:00.000Z",
      lastUpdated: "2026-12-20T10:00:00.000Z",
      kind: "subagent",
      summary: "Subagent work",
    });
    expect(parseGeminiSessionJsonl(subagentJsonl, 1000)).toBeUndefined();
  });

  it("supports legacy single-object .json files (single-line and pretty-printed) without reading messages", () => {
    const prettyLegacy = JSON.stringify(
      {
        sessionId: UUID_C,
        startTime: "2026-12-20T09:00:00.000Z",
        lastUpdated: "2026-12-20T09:30:00.000Z",
        kind: "main",
        summary: "Legacy JSON session",
        messages: [{ type: "user", content: "SECRET LEGACY MESSAGE" }],
      },
      null,
      2,
    );

    expect(parseGeminiSessionJsonl(prettyLegacy, 500)).toEqual({
      sessionId: UUID_C,
      startTimeMs: Date.parse("2026-12-20T09:00:00.000Z"),
      lastUpdatedMs: Date.parse("2026-12-20T09:30:00.000Z"),
      summary: "Legacy JSON session",
    });

    const prettyLegacyNoSummary = JSON.stringify(
      {
        sessionId: UUID_C,
        messages: [{ type: "user", content: "MUST NOT BECOME SUMMARY" }],
      },
      null,
      2,
    );
    const parsedNoSummary = parseGeminiSessionJsonl(prettyLegacyNoSummary, 7777);
    expect(parsedNoSummary).toEqual({
      sessionId: UUID_C,
      lastUpdatedMs: 7777,
    });
    expect(parsedNoSummary?.summary).toBeUndefined();
  });

  it("returns undefined for malformed content or missing sessionId", () => {
    expect(parseGeminiSessionJsonl("", 1000)).toBeUndefined();
    expect(parseGeminiSessionJsonl("not json at all", 1000)).toBeUndefined();
    expect(parseGeminiSessionJsonl(JSON.stringify({ kind: "main" }), 1000)).toBeUndefined();
  });
});

describe("FileGeminiSessionStore", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("resolves project slug via projects.json, skips subagent subdirs and malformed files", async () => {
    const root = await mkdtemp(join(tmpdir(), "voxwm-gemini-store-"));
    dirs.push(root);
    const cwd = "/home/u/Projects/voxwm";

    await writeFile(
      join(root, "projects.json"),
      JSON.stringify({ projects: { [cwd]: "voxwm" } }),
      "utf8",
    );

    const chatsDir = join(root, "tmp", "voxwm", "chats");
    await mkdir(join(chatsDir, UUID_A), { recursive: true });

    // Valid newer session
    const fileA = join(chatsDir, "session-2026-12-20T11-00-11111111.jsonl");
    await writeFile(
      fileA,
      [
        JSON.stringify({
          sessionId: UUID_A,
          startTime: "2026-12-20T11:00:00.000Z",
          lastUpdated: "2026-12-20T11:10:00.000Z",
          kind: "main",
        }),
        JSON.stringify({ $set: { summary: "Voice pipeline polish" } }),
      ].join("\n"),
      "utf8",
    );

    // Valid older legacy .json session
    const fileB = join(chatsDir, "session-2026-12-19T08-00-aaaaaaaa.json");
    await writeFile(
      fileB,
      JSON.stringify({
        sessionId: UUID_B,
        startTime: "2026-12-19T08:00:00.000Z",
        lastUpdated: "2026-12-19T08:30:00.000Z",
        summary: "Older legacy session",
      }),
      "utf8",
    );

    // Malformed file that must be skipped
    await writeFile(join(chatsDir, "session-2026-12-20T12-00-bad.jsonl"), "{broken json", "utf8");

    // Non-session file that must be ignored
    await writeFile(
      join(chatsDir, "notes.jsonl"),
      JSON.stringify({ sessionId: "ignored" }),
      "utf8",
    );

    // Subagent file nested inside a subdirectory must be ignored
    await writeFile(
      join(chatsDir, UUID_A, "session-2026-12-20T11-05-sub.jsonl"),
      JSON.stringify({
        sessionId: UUID_C,
        startTime: "2026-12-20T11:05:00.000Z",
        lastUpdated: "2026-12-20T11:15:00.000Z",
        kind: "main",
        summary: "Nested subdir should be skipped",
      }),
      "utf8",
    );

    const store = new FileGeminiSessionStore(root);
    // Trailing slash on cwd should normalize and match
    const sessions = await store.sessionsForCwd(`${cwd}/`, signal());

    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({ sessionId: UUID_A, summary: "Voice pipeline polish" });
    expect(sessions[1]).toMatchObject({ sessionId: UUID_B, summary: "Older legacy session" });
  });

  it("falls back to scanning tmp/*/.project_root when projects.json is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "voxwm-gemini-root-"));
    dirs.push(root);
    const cwd = "/home/u/Projects/ledger";

    const projDir = join(root, "tmp", "ledger-1");
    const chatsDir = join(projDir, "chats");
    await mkdir(chatsDir, { recursive: true });
    await writeFile(join(projDir, ".project_root"), `${cwd}\n`, "utf8");
    await writeFile(
      join(chatsDir, "session-2026-12-20T09-00-11111111.jsonl"),
      JSON.stringify({
        sessionId: UUID_A,
        startTime: "2026-12-20T09:00:00.000Z",
        lastUpdated: "2026-12-20T09:05:00.000Z",
        summary: "From project_root fallback",
      }),
      "utf8",
    );

    const store = new FileGeminiSessionStore(root);
    const sessions = await store.sessionsForCwd(cwd, signal());
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.summary).toBe("From project_root fallback");
  });

  it("falls back to legacy SHA-256 directory hash when projects.json and .project_root are absent", async () => {
    const root = await mkdtemp(join(tmpdir(), "voxwm-gemini-sha-"));
    dirs.push(root);
    const cwd = "/home/u/Projects/legacy";
    const hash = createHash("sha256").update(cwd).digest("hex");

    const chatsDir = join(root, "tmp", hash, "chats");
    await mkdir(chatsDir, { recursive: true });
    const file = join(chatsDir, "session-2026-12-20T07-00-aaaaaaaa.jsonl");
    await writeFile(
      file,
      JSON.stringify({
        sessionId: UUID_B,
        startTime: "2026-12-20T07:00:00.000Z",
        lastUpdated: "2026-12-20T07:10:00.000Z",
        summary: "From SHA-256 fallback",
      }),
      "utf8",
    );
    const t = new Date("2026-12-20T07:10:00.000Z");
    await utimes(file, t, t);

    const store = new FileGeminiSessionStore(root);
    const sessions = await store.sessionsForCwd(cwd, signal());
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.summary).toBe("From SHA-256 fallback");
  });
});

describe("LinuxProcessStartInspector", () => {
  it("reads start time for the current process and returns undefined for an invalid pid", async () => {
    const inspector = new LinuxProcessStartInspector();
    const selfStart = await inspector.startTimeMs(process.pid, signal());
    expect(selfStart).toBeTypeOf("number");
    expect(selfStart).toBeGreaterThan(0);
    expect(selfStart).toBeLessThanOrEqual(Date.now() + 5_000);

    const missing = await inspector.startTimeMs(999_999_999, signal());
    expect(missing).toBeUndefined();
  });
});

describe("GeminiCliProvider", () => {
  it("detects relaunched node argv, title fallback, pairs via --resume/procStart/newest, formats view, and focuses", async () => {
    const folder = join(homedir(), "folder");
    const otherFolder = join(homedir(), "other");

    const kittyWin = windowInfo({
      id: 42,
      app: "kitty",
      title: pad80("◇  Ready (folder)"),
      workspace: "6",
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
              title: "gemini",
              is_active: true,
              windows: [
                {
                  // Pane 1: relaunched node argv with --max-old-space-size, matched by procStart
                  id: 101,
                  title: pad80("◇  Ready (folder)"),
                  pid: 601,
                  cwd: folder,
                  is_active: true,
                  at_prompt: false,
                  foreground_processes: [
                    {
                      pid: 701,
                      cmdline: [
                        "/usr/bin/node",
                        "--max-old-space-size=16384",
                        "/usr/lib/node_modules/@google/gemini-cli/dist/index.js",
                      ],
                    },
                  ],
                },
                {
                  // Pane 2: explicit --resume <prefix> in same folder
                  id: 102,
                  title: pad80("✦  Working… (folder)"),
                  pid: 602,
                  cwd: folder,
                  is_active: false,
                  at_prompt: false,
                  foreground_processes: [
                    {
                      pid: 702,
                      cmdline: [
                        "/usr/bin/node",
                        "--max-old-space-size=16384",
                        "/usr/bin/gemini",
                        "--resume",
                        UUID_B.slice(0, 8),
                      ],
                    },
                  ],
                },
                {
                  // Pane 3: non-interactive -p must be ignored
                  id: 103,
                  title: "kitty",
                  pid: 603,
                  cwd: folder,
                  is_active: false,
                  at_prompt: false,
                  foreground_processes: [{ pid: 703, cmdline: ["gemini", "-p", "hi"] }],
                },
                {
                  // Pane 4: at shell prompt must be ignored even if last command was gemini
                  id: 104,
                  title: "bash",
                  pid: 604,
                  cwd: folder,
                  is_active: false,
                  at_prompt: true,
                  last_reported_cmdline: "gemini",
                  foreground_processes: [{ pid: 704, cmdline: ["bash"] }],
                },
              ],
            },
            {
              id: 12,
              title: "gemini-2",
              is_active: false,
              windows: [
                {
                  // Pane 5: fallback detection via OSC window title alone + newest unclaimed session
                  id: 105,
                  title: pad80("✋  Action Required (other)"),
                  pid: 605,
                  cwd: otherFolder,
                  is_active: true,
                  at_prompt: false,
                  foreground_processes: [{ pid: 705, cmdline: ["node", "unknown-wrapper.js"] }],
                },
                {
                  // Pane 6: fallback via last_reported_cmdline with no disk sessions yet
                  id: 106,
                  title: "gemini",
                  pid: 606,
                  cwd: "/tmp/brand-new",
                  is_active: false,
                  at_prompt: false,
                  last_reported_cmdline: "gemini",
                  foreground_processes: [{ pid: 706, cmdline: ["node"] }],
                },
              ],
            },
          ],
        },
      ],
    });

    const t1 = Date.parse("2026-12-20T10:00:00.000Z");
    const t2 = Date.parse("2026-12-20T10:30:00.000Z");
    const t3 = Date.parse("2026-12-20T11:00:00.000Z");

    const storeCalls: string[] = [];
    const store: GeminiSessionStore = {
      sessionsForCwd: async (cwd) => {
        storeCalls.push(cwd);
        if (cwd === folder) {
          return [
            { sessionId: UUID_B, startTimeMs: t2, lastUpdatedMs: t3, summary: "Database cleanup" },
            { sessionId: UUID_A, startTimeMs: t1, lastUpdatedMs: t2, summary: "Summary" },
          ] satisfies readonly GeminiSessionMetadata[];
        }
        if (cwd === otherFolder) {
          return [
            {
              sessionId: UUID_C,
              startTimeMs: t1,
              lastUpdatedMs: t3,
              summary: "Deploy pipeline review",
            },
          ];
        }
        return [];
      },
    };

    const procStart: ProcessStartInspector = {
      startTimeMs: async (pid) => (pid === 701 ? t1 + 2_000 : undefined),
    };

    const helper = new KittyHelper(remote, 0);
    const provider = new GeminiCliProvider(helper, store, procStart);
    const sessions = await provider.sessions({ windows: [kittyWin], signal: signal() });

    // Deduplicated store reads: folder appears in 2 panes but was queried only once
    expect(storeCalls.filter((c) => c === folder)).toHaveLength(1);

    expect(sessions).toHaveLength(4);
    expect(sessions[0]).toMatchObject({
      provider: "gemini-cli",
      id: UUID_A,
      title: "Summary",
      cwd: folder,
      status: "ready",
      current: true,
      windowId: 42,
    });
    expect(sessions[1]).toMatchObject({
      provider: "gemini-cli",
      id: UUID_B,
      title: "Database cleanup",
      cwd: folder,
      status: "working",
      windowId: 42,
    });
    expect(sessions[1]?.current).toBeUndefined();
    expect(sessions[2]).toMatchObject({
      provider: "gemini-cli",
      id: UUID_C,
      title: "Deploy pipeline review",
      cwd: otherFolder,
      status: "action required",
      windowId: 42,
    });
    expect(sessions[3]).toMatchObject({
      provider: "gemini-cli",
      id: "pid:706",
      title: "brand-new",
      cwd: "/tmp/brand-new",
      status: "ready",
      windowId: 42,
    });

    // Verify view line formatting
    const first = sessions[0];
    expect(first).toBeDefined();
    expect(
      formatSessionLine(provider.kind, { ...(first as NonNullable<typeof first>), current: false }),
    ).toBe('gemini session: "Summary" [ready] in ~/folder');

    const registry = new SessionRegistry([provider], new FuzzySessionMatcher(0.4));
    const view = new SessionsIntegration(registry);
    const described = await view.describe({
      windows: [kittyWin],
      focused: undefined,
      signal: signal(),
    });
    expect(described.get(42)).toEqual([
      'gemini session: "Summary" [ready] [current] in ~/folder',
      'gemini session: "Database cleanup" [working] in ~/folder',
      'gemini session: "Deploy pipeline review" [action required] in ~/other',
      'gemini session: "brand-new" [ready] in /tmp/brand-new',
    ]);

    // Switching by spoken description focuses kitty tab 12, pane 105, and WM window 42
    const { desktop, calls: wmCalls } = fakeDesktop();
    const matched = await registry.switchTo(
      { query: "deploy pipeline", app: "gemini" },
      { desktop, windows: [kittyWin], signal: signal(), notify: () => {} },
    );
    expect(matched.id).toBe(UUID_C);
    expect(calls).toEqual([
      "focus-tab:/run/user/1000/kitty-500:12",
      "focus-window:/run/user/1000/kitty-500:105",
    ]);
    expect(wmCalls).toEqual(["wm: [con_id=42] focus"]);
  });

  it("supports --resume <1-based-int> and newest unclaimed fallback across multiple panes", async () => {
    const kittyWin = windowInfo({
      id: 50,
      app: "kitty",
      title: "gemini",
      workspace: "7",
      pid: 800,
      focused: true,
    });

    const { remote } = fakeKittyRemote({
      "/run/user/1000/kitty-800": [
        {
          id: 1,
          is_focused: true,
          tabs: [
            {
              id: 21,
              title: "gemini",
              is_active: true,
              windows: [
                {
                  // Pane without flags appears first; must get newest unclaimed (UUID_A)
                  // after Pane 2 claims 1-based index 2 (UUID_B)
                  id: 201,
                  title: pad80("Gemini CLI (proj)"),
                  pid: 810,
                  cwd: "/tmp/proj",
                  is_active: true,
                  at_prompt: false,
                  foreground_processes: [{ pid: 811, cmdline: ["gemini"] }],
                },
                {
                  id: 202,
                  title: pad80("⏲  Working… (proj)"),
                  pid: 812,
                  cwd: "/tmp/proj",
                  is_active: false,
                  at_prompt: false,
                  foreground_processes: [{ pid: 813, cmdline: ["gemini", "--resume", "2"] }],
                },
              ],
            },
          ],
        },
      ],
    });

    const store: GeminiSessionStore = {
      sessionsForCwd: async () => [
        { sessionId: UUID_A, lastUpdatedMs: 2000, summary: "Newest chat" },
        { sessionId: UUID_B, lastUpdatedMs: 1000, summary: "Second chat" },
      ],
    };

    const provider = new GeminiCliProvider(new KittyHelper(remote, 0), store);
    const sessions = await provider.sessions({ windows: [kittyWin], signal: signal() });

    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({ id: UUID_A, title: "Newest chat", status: "ready" });
    expect(sessions[1]).toMatchObject({ id: UUID_B, title: "Second chat", status: "working" });
  });

  it("returns empty when kitty helper is disabled", async () => {
    const provider = new GeminiCliProvider(undefined, {
      sessionsForCwd: async () => [],
    });
    expect(await provider.sessions({ windows: [], signal: signal() })).toEqual([]);
  });
});
