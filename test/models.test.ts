import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { EXAMPLE_CONFIG, parseConfig } from "../src/config/load.ts";
import { managedModels } from "../src/daemon/compose.ts";
import { type ManagedModel, ModelKeeper } from "../src/daemon/models.ts";
import { OllamaClient } from "../src/llm/ollama.ts";

const log = pino({ level: "silent" });

function fakeModels() {
  const calls: string[] = [];
  const model = (name: string): ManagedModel => ({
    name,
    load: async () => void calls.push(`load ${name}`),
    unload: async () => void calls.push(`unload ${name}`),
  });
  return { calls, models: [model("speech"), model("planner")] };
}

describe("ModelKeeper", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("loads in order when turned on and unloads after being off long enough", async () => {
    const { calls, models } = fakeModels();
    const keeper = new ModelKeeper(models, { unloadAfterMs: 180_000, log });
    keeper.acquire();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(["load speech", "load planner"]);
    keeper.release();
    await vi.advanceTimersByTimeAsync(179_999);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.slice(2)).toEqual(["unload speech", "unload planner"]);
  });

  it("keeps the models when turned on again in time", async () => {
    const { calls, models } = fakeModels();
    const keeper = new ModelKeeper(models, { unloadAfterMs: 180_000, log });
    keeper.release();
    await vi.advanceTimersByTimeAsync(170_000);
    keeper.acquire();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls.filter((c) => c.startsWith("unload"))).toEqual([]);
  });

  it("goes on to the next model when one fails, and unloads at once when closed", async () => {
    const { calls, models } = fakeModels();
    const broken: ManagedModel = {
      name: "broken",
      unload: () => Promise.reject(new Error("offline")),
    };
    const keeper = new ModelKeeper([broken, ...models], { unloadAfterMs: 180_000, log });
    await keeper.close();
    expect(calls).toEqual(["unload speech", "unload planner"]);
  });
});

describe("managedModels", () => {
  it("lists each model once and preloads only speech and the planner", async () => {
    const raw = parse(await readFile(EXAMPLE_CONFIG, "utf8")) as Record<string, unknown>;
    const config = parseConfig(raw);
    const models = managedModels(config, { transcribe: async () => "" });
    const names = models.map((m) => m.name);
    expect(new Set(names).size).toBe(names.length);
    expect(models.filter((m) => m.load).map((m) => m.name)).toEqual([
      "speech",
      config.planner.model,
    ]);
    const lazy = parseConfig({ ...raw, models: { preload: false } });
    expect(managedModels(lazy, { transcribe: async () => "" }).some((m) => m.load)).toBe(false);
  });
});

describe("OllamaClient memory", () => {
  it("loads with the planner's context length and unloads with keep_alive 0", async () => {
    const bodies: unknown[] = [];
    const server = createServer((req, res) => {
      let data = "";
      req.on("data", (chunk) => (data += chunk));
      req.on("end", () => {
        bodies.push({ path: req.url, ...JSON.parse(data) });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const client = new OllamaClient(`http://127.0.0.1:${port}`, "30m");
      await client.load("gemma", { contextLength: 8192, timeoutMs: 1_000 });
      await client.unload("gemma", { timeoutMs: 1_000 });
    } finally {
      server.close();
    }
    const path = "/api/generate";
    expect(bodies).toEqual([
      { path, model: "gemma", keep_alive: "30m", options: { num_ctx: 8192 }, stream: false },
      { path, model: "gemma", keep_alive: 0, stream: false },
    ]);
  });
});
