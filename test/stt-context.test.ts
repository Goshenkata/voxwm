import { describe, expect, it } from "vitest";
import type { VsCodeBridge } from "../src/integrations/vscode.ts";
import type { SessionProvider } from "../src/sessions/types.ts";
import { DesktopSttContextProvider } from "../src/stt/context.ts";
import { applyTranscriptReplacements, ReplacingTranscriber } from "../src/stt/replacements.ts";
import type { TranscribeOptions, Transcriber } from "../src/stt/types.ts";
import { WhisperServerTranscriber } from "../src/stt/whisper-server.ts";

describe("DesktopSttContextProvider", () => {
  it("combines base prompt, voice targets, open windows, active sessions, VS Code files, and installed apps within maxChars", async () => {
    const provider: SessionProvider = {
      id: "claude-code",
      kind: "claude session",
      aliases: ["Claude Code", "Claude"],
      sessions: async () => [],
      focus: async () => {},
    };
    const vscode: Pick<VsCodeBridge, "instances"> = {
      instances: async () => [
        {
          socket: "/tmp/vscode.sock",
          state: {
            pid: 1,
            focused: true,
            folders: ["/home/user/voxwm"],
            workspaceName: "voxwm",
            editors: [
              {
                label: "handlers.ts",
                path: "/home/user/voxwm/src/actions/handlers.ts",
                kind: "file",
                active: true,
                dirty: false,
              },
              {
                label: "daemon.ts",
                path: "/home/user/voxwm/src/daemon/daemon.ts",
                kind: "file",
                active: false,
                dirty: false,
              },
            ],
          },
        },
      ],
    };

    const ctx = new DesktopSttContextProvider({
      basePrompt: "Voice commands for Sway.",
      voiceTargetNames: ["Claude Code", "Antigravity"],
      apps: {
        names: () => ["Firefox", "Spotify", "Ranger", "Alacritty", "VS Code"],
      },
      wm: {
        windows: async () => [
          {
            id: 1,
            app: "com.microsoft.VSCode",
            title: "voxwm",
            workspace: "1",
            focused: true,
            rect: { x: 0, y: 0, width: 1920, height: 1200 },
          },
          {
            id: 2,
            app: "org.mozilla.firefox",
            title: "GitHub",
            workspace: "2",
            focused: false,
            rect: { x: 0, y: 0, width: 1920, height: 1200 },
          },
        ],
      },
      sessions: {
        list: async () => [
          {
            provider,
            session: { provider: "claude-code", id: "1", title: "voice dictation", current: true },
          },
        ],
      },
      vscode,
      maxChars: 300,
      maxApps: 10,
      maxSessions: 5,
    });

    const result = await ctx.build();
    expect(result).toBeDefined();
    expect(result?.length).toBeLessThanOrEqual(300);
    expect(result).toContain("Voice commands for Sway");
    expect(result).toContain("Claude Code");
    expect(result).toContain("Antigravity");
    expect(result).toContain("VS Code");
    expect(result).toContain("voice dictation");
    expect(result).toContain("handlers.ts");
    expect(result).toContain("Spotify");
    expect(result).toContain("Ranger");
  });

  it("fails open when WM or session providers throw", async () => {
    const ctx = new DesktopSttContextProvider({
      basePrompt: "Base prompt.",
      apps: { names: () => ["Firefox", "Kitty"] },
      wm: {
        windows: async () => {
          throw new Error("wm unavailable");
        },
      },
      sessions: {
        list: async () => {
          throw new Error("sessions unavailable");
        },
      },
      maxChars: 200,
    });

    const result = await ctx.build();
    expect(result).toBe("Base prompt, Firefox, Kitty");
  });

  it("injects frequent shell history commands into STT context only when a terminal is focused", async () => {
    const commandHistory = { topCommands: async () => ["paru", "agy", "fastfetch"] };
    const make = (focusedApp: string) =>
      new DesktopSttContextProvider({
        basePrompt: "Sway",
        apps: { names: () => ["Firefox"] },
        wm: {
          windows: async () => [
            {
              id: 1,
              app: focusedApp,
              title: "~",
              workspace: "1",
              focused: true,
              rect: { x: 0, y: 0, width: 1920, height: 1200 },
            },
          ],
        },
        sessions: { list: async () => [] },
        commandHistory,
        terminalApps: ["kitty", "alacritty"],
        maxChars: 200,
      });

    const inTerm = await make("kitty").build();
    expect(inTerm).toContain("paru");
    expect(inTerm).toContain("agy");
    expect(inTerm).toContain("fastfetch");

    const inBrowser = await make("firefox").build();
    expect(inBrowser).not.toContain("paru");
    expect(inBrowser).not.toContain("fastfetch");
  });
});

describe("ReplacingTranscriber", () => {
  it("applies case-insensitive phrase replacements longest-first", async () => {
    const replacements = {
      "code code": "Claude Code",
      "quad code": "Claude Code",
      "anti-gravity": "Antigravity",
    };
    expect(applyTranscriptReplacements("Open code code.", replacements)).toBe("Open Claude Code.");
    expect(applyTranscriptReplacements("Open Code, Code.", replacements)).toBe("Open Claude Code.");
    expect(
      applyTranscriptReplacements(
        "Switch to Code Code session about voice dictation.",
        replacements,
      ),
    ).toBe("Switch to Claude Code session about voice dictation.");
    expect(applyTranscriptReplacements("Open anti gravity.", replacements)).toBe(
      "Open Antigravity.",
    );

    const seen: (AbortSignal | TranscribeOptions | undefined)[] = [];
    const inner: Transcriber = {
      async transcribe(_audio, options) {
        seen.push(options);
        return "Open quad code and anti-gravity";
      },
    };
    const wrapped = new ReplacingTranscriber(inner, replacements);
    const out = await wrapped.transcribe(new Float32Array([0.1]), { context: "dynamic ctx" });
    expect(out).toBe("Open Claude Code and Antigravity");
    expect(seen[0]).toEqual({ context: "dynamic ctx" });
  });
});

describe("WhisperServerTranscriber dynamic context", () => {
  it("overrides static prompt when per-utterance context is passed", async () => {
    let sentPrompt: FormDataEntryValue | null = null;
    const transcriber = new WhisperServerTranscriber({
      url: "http://127.0.0.1:8178",
      language: "en",
      prompt: "static prompt",
      timeoutMs: 5_000,
      fetch: async (_input, init) => {
        const body = init?.body as FormData;
        sentPrompt = body.get("prompt");
        return new Response(JSON.stringify({ text: "Open Claude Code." }), { status: 200 });
      },
    });

    const text = await transcriber.transcribe(new Float32Array(160), {
      context: "dynamic apps and sessions",
    });
    expect(text).toBe("Open Claude Code.");
    expect(sentPrompt).toBe("dynamic apps and sessions");
  });
});
