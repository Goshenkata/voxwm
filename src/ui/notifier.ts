import { run } from "../util/process.ts";

export type Urgency = "low" | "normal" | "critical";

export interface Notifier {
  notify(summary: string, body: string, urgency?: Urgency): void;
}

/** Desktop notifications through notify-send. Each one replaces the previous voxwm notification. */
export class NotifySendNotifier implements Notifier {
  notify(summary: string, body: string, urgency: Urgency = "normal"): void {
    run("notify-send", [
      "--app-name=voxwm",
      `--urgency=${urgency}`,
      "--hint=string:x-canonical-private-synchronous:voxwm",
      summary,
      body,
    ]).catch(() => {});
  }
}

export class SilentNotifier implements Notifier {
  notify(): void {}
}
