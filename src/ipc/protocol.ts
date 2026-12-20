/**
 * The control socket: one JSON object per line. Clients send a request; the daemon answers with
 * one response, or with a stream of status lines for `subscribe`.
 */
import { z } from "zod";
import { PHASES } from "../status/status.ts";

export const RequestSchema = z.discriminatedUnion("cmd", [
  z.object({ cmd: z.literal("toggle") }),
  z.object({ cmd: z.literal("on") }),
  z.object({ cmd: z.literal("off") }),
  z.object({ cmd: z.literal("stop") }),
  z.object({ cmd: z.literal("status") }),
  z.object({ cmd: z.literal("subscribe") }),
  z.object({ cmd: z.literal("quit") }),
  /** Runs text as if it had been spoken. */
  z.object({ cmd: z.literal("run"), text: z.string().min(1).max(500) }),
  z.object({ cmd: z.literal("confirm"), answer: z.boolean() }),
]);
export type Request = z.infer<typeof RequestSchema>;

export const StatusSchema = z.object({
  phase: z.enum(PHASES),
  message: z.string().optional(),
  updatedAt: z.number(),
});

export const ResponseSchema = z.union([
  z.object({ ok: z.literal(true), status: StatusSchema, detail: z.string().optional() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type Response = z.infer<typeof ResponseSchema>;
