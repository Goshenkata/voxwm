import { describe, expect, it, vi } from "vitest";
import type { OllamaClient } from "../src/llm/ollama.ts";
import {
  DesktopScreenSnapshotter,
  DisabledLocator,
  OllamaVisionLocator,
  toScreen,
} from "../src/vision/locator.ts";
import { fakeDesktop } from "./helpers.ts";

const signal = () => new AbortController().signal;

describe("toScreen", () => {
  it("maps 0..1000 normalized coordinates into output layout coordinates", () => {
    expect(toScreen({ x: 100, y: 50, width: 1920, height: 1200 }, 500, 250)).toEqual({
      x: 1060,
      y: 350,
    });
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
