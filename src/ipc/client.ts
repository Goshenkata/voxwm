import { createConnection, type Socket } from "node:net";
import { createInterface } from "node:readline";
import type { Status } from "../status/status.ts";
import { type Request, type Response, ResponseSchema } from "./protocol.ts";

export class NotRunningError extends Error {
  override name = "NotRunningError";
}

function connect(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => resolve(socket));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      const missing = error.code === "ENOENT" || error.code === "ECONNREFUSED";
      reject(missing ? new NotRunningError("voxwm is not running") : error);
    });
  });
}

function parse(line: string): Response {
  return ResponseSchema.parse(JSON.parse(line));
}

/** Sends one request and resolves with the daemon's answer. */
export async function request(
  path: string,
  message: Exclude<Request, { cmd: "subscribe" }>,
  timeoutMs = 60_000,
): Promise<Response> {
  const socket = await connect(path);
  try {
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("voxwm did not answer")));
    socket.write(`${JSON.stringify(message)}\n`);
    for await (const line of createInterface({ input: socket })) return parse(line);
    throw new Error("voxwm closed the connection");
  } finally {
    socket.destroy();
  }
}

/** Streams status changes until the daemon goes away; resolves when the connection closes. */
export async function subscribe(path: string, onStatus: (status: Status) => void): Promise<void> {
  const socket = await connect(path);
  socket.write(`${JSON.stringify({ cmd: "subscribe" })}\n`);
  for await (const line of createInterface({ input: socket })) {
    const response = parse(line);
    if (response.ok) onStatus(response.status);
  }
}
