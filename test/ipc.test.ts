import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NotRunningError, request, subscribe } from "../src/ipc/client.ts";
import { AlreadyRunningError, type ControlTarget, listen } from "../src/ipc/server.ts";
import type { Status } from "../src/status/status.ts";

function fakeTarget() {
  let status: Status = { phase: "off", updatedAt: 0 };
  const listeners = new Set<(s: Status) => void>();
  const target: ControlTarget = {
    status: () => status,
    onStatus: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    handle: async (req) => {
      if (req.cmd === "toggle") {
        status = { phase: status.phase === "off" ? "listening" : "off", updatedAt: 1 };
        for (const l of listeners) l(status);
      }
      if (req.cmd === "run") return `ran ${req.text}`;
      return undefined;
    },
  };
  return target;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function serve() {
  const dir = await mkdtemp(join(tmpdir(), "voxwm-ipc-"));
  const path = join(dir, "voxwm.sock");
  const target = fakeTarget();
  const server = await listen(path, target);
  cleanups.push(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { path, target };
}

describe("control socket", () => {
  it("answers requests with the new status and a detail", async () => {
    const { path } = await serve();
    expect(await request(path, { cmd: "toggle" })).toMatchObject({
      ok: true,
      status: { phase: "listening" },
    });
    expect(await request(path, { cmd: "run", text: "focus left" })).toMatchObject({
      detail: "ran focus left",
    });
  });

  it("streams status changes to subscribers", async () => {
    const { path } = await serve();
    const seen: string[] = [];
    void subscribe(path, (s) => seen.push(s.phase));
    await new Promise((r) => setTimeout(r, 50));
    await request(path, { cmd: "toggle" });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(["off", "listening"]);
  });

  it("is private to the user and refuses a second daemon", async () => {
    const { path } = await serve();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await expect(listen(path, fakeTarget())).rejects.toBeInstanceOf(AlreadyRunningError);
  });

  it("reports a missing daemon clearly", async () => {
    await expect(request("/tmp/voxwm-no-such.sock", { cmd: "status" })).rejects.toBeInstanceOf(
      NotRunningError,
    );
  });
});
