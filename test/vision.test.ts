import { describe, expect, it, vi } from "vitest";
import { DesktopView } from "../src/integrations/view.ts";
import { OllamaPlanner, SCREEN_NOTE } from "../src/intent/planner.ts";
import type { OllamaClient } from "../src/llm/ollama.ts";
import { NO_SESSIONS } from "../src/sessions/registry.ts";
import {
  DesktopScreenSnapshotter,
  DisabledLocator,
  type LocateEvent,
  locateRegion,
  OllamaVisionLocator,
  toScreen,
} from "../src/vision/locator.ts";
import { fakeApps, fakeBrowser, fakeDesktop, windowInfo } from "./helpers.ts";

const signal = () => new AbortController().signal;

describe("toScreen", () => {
  it("maps 0..1000 normalized coordinates into output layout coordinates", () => {
    expect(toScreen({ x: 100, y: 50, width: 1920, height: 1200 }, 500, 250)).toEqual({
      x: 1060,
      y: 350,
    });
  });
});

describe("locateRegion", () => {
  const output = { x: 0, y: 0, width: 1920, height: 1200 };

  it("excludes desktop status bars by cropping to focused-workspace windows", () => {
    const windows = [
      windowInfo({
        id: 1,
        app: "firefox",
        workspace: "1",
        focused: true,
        rect: { x: 0, y: 54, width: 1920, height: 1146 },
      }),
      windowInfo({
        id: 2,
        app: "kitty",
        workspace: "2",
        focused: false,
        rect: { x: 0, y: 0, width: 1920, height: 1200 },
      }),
    ];
    expect(locateRegion(output, windows, "Messages")).toEqual({
      x: 0,
      y: 54,
      width: 1920,
      height: 1146,
    });
  });

  it("includes full output when explicitly targeting the status bar or on an empty workspace", () => {
    const windows = [
      windowInfo({
        id: 1,
        app: "firefox",
        workspace: "1",
        focused: true,
        rect: { x: 0, y: 54, width: 1920, height: 1146 },
      }),
    ];
    expect(locateRegion(output, windows, "the battery icon")).toEqual(output);
    expect(locateRegion(output, [], "Messages")).toEqual(output);
  });
});

describe("OllamaVisionLocator", () => {
  it("passes think, contextLength, and screenshot image to Ollama and maps the point", async () => {
    const { desktop } = fakeDesktop();
    const structured = vi.fn(async () => ({ found: true, x: 250, y: 500 }));
    const ollama = { structured } as unknown as OllamaClient;
    const locator = new OllamaVisionLocator(desktop, ollama, {
      model: "gemma4:e4b",
      think: false,
      contextLength: 8192,
      timeoutMs: 20_000,
    });

    const point = await locator.locate("close button", signal());
    expect(point).toEqual({ x: 480, y: 600 });
    expect(structured).toHaveBeenCalledTimes(1);
    const [, request] = structured.mock.calls[0] as unknown as [
      unknown,
      {
        model: string;
        think?: boolean;
        contextLength?: number;
        maxTokens?: number;
        messages: { content: string; images?: string[] }[];
      },
    ];
    expect(request.model).toBe("gemma4:e4b");
    expect(request.think).toBe(false);
    expect(request.contextLength).toBe(8192);
    expect(request.maxTokens).toBeGreaterThanOrEqual(128);
    expect(request.messages[0]?.content).toContain("close button");
    expect(request.messages[0]?.images).toHaveLength(1);
  });

  it("returns undefined when the model reports found: false", async () => {
    const { desktop } = fakeDesktop();
    const ollama = {
      structured: vi.fn(async () => ({ found: false, x: 0, y: 0 })),
    } as unknown as OllamaClient;
    const locator = new OllamaVisionLocator(desktop, ollama, {
      model: "gemma4:e4b",
      think: false,
      timeoutMs: 10_000,
    });

    expect(await locator.locate("nonexistent", signal())).toBeUndefined();
  });
});

describe("DesktopScreenSnapshotter", () => {
  it("captures the focused monitor as base64", async () => {
    const { desktop } = fakeDesktop();
    const snapshotter = new DesktopScreenSnapshotter(desktop);
    const b64 = await snapshotter.capture(signal());
    expect(b64).toBe(Buffer.from("png").toString("base64"));
  });
});

describe("DisabledLocator", () => {
  it("explains that vision.enabled is required", async () => {
    await expect(new DisabledLocator().locate()).rejects.toThrow(/vision\.enabled/);
  });
});

describe("OllamaVisionLocator telemetry", () => {
  it("reports locate events via onLocate", async () => {
    const { desktop } = fakeDesktop();
    const events: LocateEvent[] = [];
    const ollama = {
      structured: vi.fn(async () => ({ found: true, x: 500, y: 250 })),
    } as unknown as OllamaClient;
    const locator = new OllamaVisionLocator(desktop, ollama, {
      model: "gemma4:e4b",
      think: false,
      timeoutMs: 10_000,
      onLocate: (e) => events.push(e),
    });

    await locator.locate("Apply", signal());
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      target: "Apply",
      found: true,
      point: { x: 960, y: 300 },
    });
  });
});

describe("OllamaPlanner always-on vision", () => {
  it("captures and attaches a screenshot on round 1 when captureScreen is configured", async () => {
    const structured = vi.fn(async () => ({
      steps: [{ action: "click", target: "NIGHTCORE MIX" }],
      finish: { success: true, reason: "clicked video" },
    }));
    const resolved: { vision: boolean; request: string }[] = [];
    const planner = new OllamaPlanner({ structured } as unknown as OllamaClient, {
      model: "gemma4:e4b",
      think: false,
      timeoutMs: 10_000,
      windowManager: "sway",
      view: new DesktopView([]),
      captureScreen: async () => "JPEG_BASE64",
      onResolve: (info) => resolved.push(info),
    });

    const intent = await planner.resolve(
      { raw: "Play the upper left.", text: "play the upper left" },
      {
        snapshot: async () => ({ focused: undefined, windows: [], workspaces: [] }),
        apps: fakeApps().apps,
        browser: fakeBrowser().browser,
        sessions: NO_SESSIONS,
        signal: signal(),
      },
    );

    expect(intent.kind).toBe("plan");
    expect(resolved).toEqual([{ vision: true, request: "Play the upper left." }]);
    const [, req] = structured.mock.calls[0] as unknown as [
      unknown,
      { messages: { content: string; images?: string[] }[] },
    ];
    expect(req.messages[1]?.images).toEqual(["JPEG_BASE64"]);
    expect(req.messages[1]?.content).toContain(SCREEN_NOTE);
  });
});
