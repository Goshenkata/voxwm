import { chmod, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { errorMessage } from "../core/types.ts";
import type { Status } from "../status/status.ts";
import { type Request, RequestSchema, type Response } from "./protocol.ts";

export interface ControlTarget {
  handle(request: Exclude<Request, { cmd: "subscribe" }>): Promise<string | undefined>;
  status(): Status;
  /** Calls `listener` on every status change; returns an unsubscribe function. */
  onStatus(listener: (status: Status) => void): () => void;
}

function send(socket: Socket, message: Response): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
}

/** Resolves true if a daemon already answers on `path`. */
function isAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

export class AlreadyRunningError extends Error {
  override name = "AlreadyRunningError";
}

export async function listen(path: string, target: ControlTarget): Promise<Server> {
  if (await isAlive(path)) throw new AlreadyRunningError(`voxwm is already running (${path})`);
  await unlink(path).catch(() => {});

  const server = createServer((socket) => {
    let unsubscribe: (() => void) | undefined;
    socket.on("close", () => unsubscribe?.());
    socket.on("error", () => {});
    const lines = createInterface({ input: socket });
    lines.on("line", async (line) => {
      const parsed = RequestSchema.safeParse(safeJson(line));
      if (!parsed.success) return send(socket, { ok: false, error: "bad request" });
      const request = parsed.data;
      if (request.cmd === "subscribe") {
        unsubscribe ??= target.onStatus((status) => send(socket, { ok: true, status }));
        return send(socket, { ok: true, status: target.status() });
      }
      try {
        const detail = await target.handle(request);
        send(socket, { ok: true, status: target.status(), ...(detail ? { detail } : {}) });
      } catch (error) {
        send(socket, { ok: false, error: errorMessage(error) });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  await chmod(path, 0o600); // only this user may control the microphone
  return server;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
