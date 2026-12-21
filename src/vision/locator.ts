/** Finds a described element on the focused monitor with a vision model. */
import { z } from "zod";
import type { Point, Rect } from "../core/types.ts";
import type { Desktop } from "../desktop/types.ts";
import type { OllamaClient } from "../llm/ollama.ts";

export interface ElementLocator {
  /** A point in layout coordinates, or undefined when the element is not visible. */
  locate(target: string, signal: AbortSignal): Promise<Point | undefined>;
}

/** Captures the focused monitor as a base64-encoded image for multimodal planner rounds. */
export interface ScreenSnapshotter {
  capture(signal: AbortSignal): Promise<string>;
}

/** Coordinates normalized to 0..1000 across the image, origin at the top left. */
const Located = z.object({
  found: z.boolean(),
  x: z.number().int().min(0).max(1000),
  y: z.number().int().min(0).max(1000),
});

export function toScreen(rect: Rect, x: number, y: number): Point {
  return { x: rect.x + (x / 1000) * rect.width, y: rect.y + (y / 1000) * rect.height };
}

export interface LocateEvent {
  readonly target: string;
  readonly found: boolean;
  readonly point?: Point;
  readonly ms: number;
}

export interface VisionOptions {
  readonly model: string;
  readonly think?: boolean | undefined;
  readonly contextLength?: number | undefined;
  readonly timeoutMs: number;
  readonly onLocate?: (event: LocateEvent) => void;
}

const VISION_CAPTURE = { format: "jpeg", quality: 80 } as const;

export class DesktopScreenSnapshotter implements ScreenSnapshotter {
  readonly #desktop: Desktop;

  constructor(desktop: Desktop) {
    this.#desktop = desktop;
  }

  async capture(signal: AbortSignal): Promise<string> {
    const output = await this.#desktop.wm.focusedOutput(signal);
    const image = await this.#desktop.screen.capture(output.rect, signal, VISION_CAPTURE);
    return image.toString("base64");
  }
}

export class OllamaVisionLocator implements ElementLocator {
  readonly #desktop: Desktop;
  readonly #ollama: OllamaClient;
  readonly #options: VisionOptions;

  constructor(desktop: Desktop, ollama: OllamaClient, options: VisionOptions) {
    this.#desktop = desktop;
    this.#ollama = ollama;
    this.#options = options;
  }

  async locate(target: string, signal: AbortSignal): Promise<Point | undefined> {
    const started = performance.now();
    const output = await this.#desktop.wm.focusedOutput(signal);
    const image = await this.#desktop.screen.capture(output.rect, signal, VISION_CAPTURE);
    const answer = await this.#ollama.structured(Located, {
      model: this.#options.model,
      think: this.#options.think,
      contextLength: this.#options.contextLength,
      timeoutMs: this.#options.timeoutMs,
      signal,
      maxTokens: 128,
      messages: [
        {
          role: "user",
          content: `Find the center of: ${target}. Reply with JSON {"found": true, "x": ..., "y": ...} using coordinates normalized from 0 to 1000 with the origin at the top left (x horizontal, y vertical), or {"found": false, "x": 0, "y": 0} if it is not visible.`,
          images: [image.toString("base64")],
        },
      ],
    });
    const point = answer.found ? toScreen(output.rect, answer.x, answer.y) : undefined;
    this.#options.onLocate?.({
      target,
      found: answer.found,
      ...(point ? { point: { x: Math.round(point.x), y: Math.round(point.y) } } : {}),
      ms: Math.round(performance.now() - started),
    });
    return point;
  }
}

export class DisabledLocator implements ElementLocator {
  async locate(): Promise<Point | undefined> {
    throw new Error("clicking on screen elements needs vision.enabled in the settings");
  }
}
