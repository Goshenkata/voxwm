import { run } from "../util/process.ts";

export type Urgency = "low" | "normal" | "critical";

export interface Notifier {
  notify(summary: string, body: string, urgency?: Urgency, timeoutMs?: number): void;
}

/** Desktop notifications through notify-send. Each one replaces the previous voxwm notification. */
export class NotifySendNotifier implements Notifier {
  readonly #timeoutMs: number;

  constructor(timeoutMs = 1_500) {
    this.#timeoutMs = timeoutMs;
  }

  notify(
    summary: string,
    body: string,
    urgency: Urgency = "normal",
    timeoutMs: number = this.#timeoutMs,
  ): void {
    run("notify-send", [
      "--app-name=voxwm",
      `--urgency=${urgency}`,
      `--expire-time=${timeoutMs}`,
      "--hint=string:x-canonical-private-synchronous:voxwm",
      summary,
      body,
    ]).catch(() => {});
  }
}

export class SilentNotifier implements Notifier {
  notify(): void {}
}
