/**
 * The native messaging host: started by the browser when the voxwm extension connects, it relays
 * requests from the voxwm daemon (over a private Unix socket) to the extension (over stdio).
 * stdout carries only the browser protocol, so nothing else may be printed.
 */
import { chmod, unlink } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { paths } from "../config/paths.ts";
import { errorMessage } from "../core/types.ts";
import { decodeMessages, encodeMessage } from "./native-messaging.ts";
import { BROWSER_NAMES, type BrowserName } from "./types.ts";

const Hello = z.object({ type: z.literal("hello"), browser: z.enum(BROWSER_NAMES) });
const Reply = z.object({
  id: z.number(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});
const Request = z.object({
  op: z.string().min(1).max(40),
  args: z.record(z.string(), z.unknown()).optional(),
});

export type BridgeReply = z.infer<typeof Reply>;

const REPLY_TIMEOUT_MS = 5_000;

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

/** A free socket path for this browser; a second instance (another profile) gets its pid. */
async function socketPath(browser: BrowserName): Promise<string> {
  const plain = join(paths.browserSocketDir(), `voxwm-browser-${browser}.sock`);
  if (!(await isAlive(plain))) return plain;
  return join(paths.browserSocketDir(), `voxwm-browser-${browser}-${process.pid}.sock`);
}

export interface HostIo {
  readonly input: AsyncIterable<Buffer>;
  write(chunk: Buffer): void;
  log(message: string): void;
}

/** Runs until the browser closes stdin. */
export async function runHost(io: HostIo): Promise<void> {
  const messages = decodeMessages(io.input);
  const first = await messages.next();
  const hello = Hello.safeParse(first.value);
  if (first.done || !hello.success) throw new Error("the extension did not say hello");
  const browser = hello.data.browser;

  let nextId = 0;
  const pending = new Map<number, (reply: BridgeReply) => void>();

  const relay = (op: string, args: Record<string, unknown> | undefined): Promise<BridgeReply> => {
    const id = ++nextId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ id, ok: false, error: `${browser} did not answer` });
      }, REPLY_TIMEOUT_MS);
      pending.set(id, (reply) => {
        clearTimeout(timer);
        resolve(reply);
      });
      io.write(encodeMessage({ id, op, args }));
    });
  };

  const serve = async (socket: Socket) => {
    for await (const line of createInterface({ input: socket })) {
      const request = Request.safeParse(JSON.parse(line));
      const reply = request.success
        ? await relay(request.data.op, request.data.args)
        : { id: 0, ok: false, error: "bad request" };
      if (!socket.destroyed) socket.write(`${JSON.stringify({ ...reply, browser })}\n`);
    }
  };

  const path = await socketPath(browser);
  await unlink(path).catch(() => {});
  const server = createServer((socket) => {
    serve(socket).catch((error) => {
      io.log(`connection failed: ${errorMessage(error)}`);
      socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  await chmod(path, 0o600);
  io.log(`${browser} connected, listening on ${path}`);

  try {
    for await (const message of messages) {
      const reply = Reply.safeParse(message);
      if (reply.success) pending.get(reply.data.id)?.(reply.data);
      pending.delete(reply.success ? reply.data.id : -1);
    }
  } finally {
    server.close();
    await unlink(path).catch(() => {});
    io.log(`${browser} disconnected`);
  }
}
