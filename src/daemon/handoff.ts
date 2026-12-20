/**
 * One hand-off to an app's own dictation: started when speech starts in a chat window, then
 * either finished (the app sends what it heard) or cancelled (it was a command for voxwm).
 */
import type { Keyboard } from "../desktop/types.ts";
import type { VoiceTarget } from "../integrations/dictation.ts";

export class Handoff {
  readonly target: VoiceTarget;
  readonly #keyboard: Keyboard;
  #started: Promise<void> | undefined;
  #ended = false;

  constructor(target: VoiceTarget, keyboard: Keyboard) {
    this.target = target;
    this.#keyboard = keyboard;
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
  async finish(): Promise<void> {
    if (!this.target.trigger) return;
    await this.#stop();
    if (this.target.after.length) await this.#keyboard.press(this.target.after);
  }

  /** Stops recording and throws it away. */
  async cancel(): Promise<void> {
    const { trigger } = this.target;
    if (!trigger) return;
    // A held key is let go first; a toggle is cancelled while still recording.
    if ("hold" in trigger) await this.#stop();
    else await this.#settle();
    if (this.target.cancel.length) await this.#keyboard.press(this.target.cancel);
  }

  async #settle(): Promise<boolean> {
    if (this.#ended) return false;
    this.#ended = true;
    await this.#started?.catch(() => undefined);
    return true;
  }

  async #stop(): Promise<void> {
    if (!(await this.#settle())) return;
    const { trigger } = this.target;
    if (!trigger) return;
    if ("hold" in trigger) await this.#keyboard.release(trigger.hold);
    else await this.#keyboard.press(trigger.toggle);
  }
}
