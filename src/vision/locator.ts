/** Finds a described element on the focused monitor with a vision model. */
import { z } from "zod";
import type { Point, Rect } from "../core/types.ts";
import type { Desktop, WindowInfo } from "../desktop/types.ts";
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

const BAR_TARGET =
  /\b(?:waybar|status ?bar|top ?bar|bottom ?bar|panel|tray|clock|battery|wifi|volume)\b/i;

/**
 * The usable capture area on the focused monitor: the bounding box of windows on the focused
 * workspace, clamped inside `output`. Excludes desktop status bars (waybar/i3bar) so vision
 * never reads voxwm's own status text and clicks its toggle button.
 */
export function locateRegion(output: Rect, windows: readonly WindowInfo[], target = ""): Rect {
  if (target && BAR_TARGET.test(target)) return output;
  const focused = windows.find((w) => w.focused);
  const ws = focused?.workspace;
  const onWorkspace = (ws ? windows.filter((w) => w.workspace === ws) : windows).filter(
    (w) => w.rect.width > 0 && w.rect.height > 0,
  );
  if (onWorkspace.length === 0) return output;
  const x1 = Math.max(output.x, Math.min(...onWorkspace.map((w) => w.rect.x)));
  const y1 = Math.max(output.y, Math.min(...onWorkspace.map((w) => w.rect.y)));
  const x2 = Math.min(
    output.x + output.width,
    Math.max(...onWorkspace.map((w) => w.rect.x + w.rect.width)),
  );
  const y2 = Math.min(
    output.y + output.height,
    Math.max(...onWorkspace.map((w) => w.rect.y + w.rect.height)),
  );
  if (x2 - x1 < 50 || y2 - y1 < 50) return output;
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

export class DesktopScreenSnapshotter implements ScreenSnapshotter {
  readonly #desktop: Desktop;

  constructor(desktop: Desktop) {
    this.#desktop = desktop;
  }

  async capture(signal: AbortSignal): Promise<string> {
    const [output, windows] = await Promise.all([
      this.#desktop.wm.focusedOutput(signal),
      this.#desktop.wm.windows(signal).catch(() => [] as WindowInfo[]),
    ]);
    const region = locateRegion(output.rect, windows);
    const image = await this.#desktop.screen.capture(region, signal, VISION_CAPTURE);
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
    const [output, windows] = await Promise.all([
      this.#desktop.wm.focusedOutput(signal),
      this.#desktop.wm.windows(signal).catch(() => [] as WindowInfo[]),
    ]);
    const region = locateRegion(output.rect, windows, target);
    const image = await this.#desktop.screen.capture(region, signal, VISION_CAPTURE);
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
    const point = answer.found ? toScreen(region, answer.x, answer.y) : undefined;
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
