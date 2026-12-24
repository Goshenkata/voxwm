/**
 * Keeps the GPU models loaded while voxwm listens and frees their memory once it has been off for
 * a while, so other programs can use the GPU. Turning it off and on again within that time costs
 * nothing.
 */
import type { Logger } from "pino";
import { errorMessage } from "../core/types.ts";

export interface ManagedModel {
  readonly name: string;
  /** Loads the model ahead of its first use. Left out: it loads when first needed. */
  load?(): Promise<void>;
  unload(): Promise<void>;
}

export interface ModelLifecycle {
  /** voxwm was turned on: load the models now, before the first command needs them. */
  acquire(): void;
  /** voxwm is off and idle: free the models unless it's used again soon. */
  release(): void;
  /** voxwm is quitting: free the models now. */
  close(): Promise<void>;
}

export const UNMANAGED_MODELS: ModelLifecycle = {
  acquire: () => {},
  release: () => {},
  close: async () => {},
};

export class ModelKeeper implements ModelLifecycle {
  readonly #models: readonly ManagedModel[];
  readonly #unloadAfterMs: number;
  readonly #log: Logger;
  #timer: NodeJS.Timeout | undefined;
  /** Loads and unloads run one at a time: in order, and never against each other. */
  #work: Promise<void> = Promise.resolve();

  /** `models` load in the order given: the first gets GPU memory first. */
  constructor(models: readonly ManagedModel[], options: { unloadAfterMs: number; log: Logger }) {
    this.#models = models;
    this.#unloadAfterMs = options.unloadAfterMs;
    this.#log = options.log;
  }

  acquire(): void {
    clearTimeout(this.#timer);
    void this.#enqueue("load");
  }

  release(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#enqueue("unload"), this.#unloadAfterMs);
    this.#timer.unref();
  }

  async close(): Promise<void> {
    clearTimeout(this.#timer);
    await this.#enqueue("unload");
  }

  #enqueue(operation: "load" | "unload"): Promise<void> {
    this.#work = this.#work.then(async () => {
      const ms: Record<string, number> = {};
      for (const model of this.#models) {
        if (!model[operation]) continue;
        const started = performance.now();
        try {
          await model[operation]();
          ms[model.name] = Math.round(performance.now() - started);
        } catch (error) {
          this.#log.warn({ model: model.name, error: errorMessage(error) }, `${operation} failed`);
        }
      }
      this.#log.info({ ms }, operation === "load" ? "models loaded" : "models unloaded");
    });
    return this.#work;
  }
}
