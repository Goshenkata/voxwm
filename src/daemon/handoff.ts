/**
 * One hand-off to an app's own dictation: started when speech begins in a chat window, then
 * finished (the app sends what it heard), cancelled (it was a command for voxwm) or abandoned (it
 * was a noise).
 */
import type { Keyboard } from "../desktop/types.ts";
import type { VoiceTarget } from "../integrations/dictation.ts";

export class Handoff {
  readonly target: VoiceTarget;
  readonly #keyboard: Keyboard;
  readonly #sleep: (ms: number) => Promise<void>;
  #started: Promise<void> | undefined;
  #ended = false;
  #markDone!: () => void;
  /** Resolves once the app is no longer recording for this hand-off, so the next one can start
   * without the two sets of key presses interleaving. */
  readonly done: Promise<void>;

  constructor(
    target: VoiceTarget,
    keyboard: Keyboard,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.target = target;
    this.#keyboard = keyboard;
    this.#sleep = sleep;
    this.done = new Promise((resolve) => {
      this.#markDone = resolve;
    });
    if (!target.trigger) this.#markDone();
  }

  /** Starts the app recording: holds or presses its push-to-talk key. */
  start(): Promise<void> {
    const { trigger } = this.target;
    this.#started ??= !trigger
      ? Promise.resolve()
      : "hold" in trigger
        ? this.#keyboard.hold(trigger.hold)
        : this.#keyboard.press(trigger.toggle);
    return this.#started;
  }

  /** Stops recording so the app transcribes and (if set up to) sends it. */
  finish(): Promise<void> {
    return this.#end(async () => {
      if (!(await this.#stop())) return;
      if (this.target.after.length) {
        if (this.target.afterDelayMs && this.target.afterDelayMs > 0)
          await this.#sleep(this.target.afterDelayMs);
        await this.#keyboard.press(this.target.after);
      }
    });
  }

  /** Stops recording and throws it away (its cancel keys, Escape for Claude). */
  cancel(): Promise<void> {
    return this.#end(async () => {
      const { trigger } = this.target;
      if (!trigger) return;
      // A held key is let go first; a toggle is cancelled while still recording unless the app
      // requires stopping first before clearing (`cancelAfterStop`).
      if ("hold" in trigger || this.target.cancelAfterStop) {
        if (!(await this.#stop())) return;
      } else if (!(await this.#settle())) return;
      if (this.target.cancel.length) {
        if (this.target.cancelDelayMs && this.target.cancelDelayMs > 0)
          await this.#sleep(this.target.cancelDelayMs);
        await this.#keyboard.press(this.target.cancel);
        if (this.target.cancelAfterStop) await this.#sleep(100);
      }
    });
  }

  /** Stops recording without the cancel keys: for a noise, where the app has nothing to send, and
   * Escape could interrupt what the app is doing (Claude writing a reply). */
  abandon(): Promise<void> {
    return this.#end(() => this.#stop().then(() => undefined));
  }

  async #end(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } finally {
      this.#markDone();
    }
  }

  async #settle(): Promise<boolean> {
    if (this.#ended) return false;
    this.#ended = true;
    await this.#started?.catch(() => undefined);
    return true;
  }

  /** Lets go of or presses the key again; false if this hand-off had already ended. */
  async #stop(): Promise<boolean> {
    if (!(await this.#settle())) return false;
    const { trigger } = this.target;
    if (!trigger) return true;
    if ("hold" in trigger) await this.#keyboard.release(trigger.hold);
    else await this.#keyboard.press(trigger.toggle);
    return true;
  }
}
