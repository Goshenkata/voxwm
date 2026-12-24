/**
 * Speech that isn't a command by itself: the start of one cut off by a pause ("go to"), and words
 * that ask for nothing ("hey", "okay"). The planner would guess an action for both, so they stop
 * here; the daemon joins a cut-off start with what's said next.
 */
import type { Intent, Resolver, Utterance } from "./types.ts";

const CUT_OFF =
  /^(?:(?:can you |just )?(?:go|got|switch|move|move (?:it|this|that)|send (?:it|this|that)|scroll) to|open(?: up| the| a)?|launch|run|click(?: on)?|tap|press|type|write|focus(?: on)?|search(?: for)?|look up|look for|find(?: me)?|play me|put on|to|the|on|in|for|with)$|^(?:(?:go|got|switch|move|move (?:it|this|that)|send (?:it|this|that)) to )?(?:the |my )?(?:work ?space|desktop)(?: number)?$/;

const CHATTER =
  /^(?:hey|hi|hello|yo|yeah|yep|yes|no|nope|nah|okay|ok|right|sure|alright|well|bro|dude|man|oh|wow|cool|nice|hmm|so|and|but|what|huh|sorry|test|testing|prova)(?: (?:there|bro|man|dude|yeah|okay|ok|no|yes|test|testing|prova))*$/;

/** First words of a new command: what follows a cut-off start isn't its ending then. */
const NEW_COMMAND =
  /^(?:go|got|open|close|launch|run|start|switch|move|send|scroll|click|tap|press|type|write|focus|search|look|find|play|pause|stop|mute|unmute|next|previous|make|put|resize|undo|copy|paste|refresh|reload|show|full ?screen|skip|turn|new)\b/;

/** The start of a command whose end is missing: "go to", "go to workspace", "click". */
export const isCutOff = (text: string): boolean => CUT_OFF.test(text);

/** Greetings, acknowledgements and the like: nothing to do. */
export const isChatter = (text: string): boolean => CHATTER.test(text);

/** The cut-off start and what was said next as one command, unless the latter is its own. */
export function joinCutOff(start: Utterance, next: Utterance): Utterance | undefined {
  if (!next.text || NEW_COMMAND.test(next.text) || isChatter(next.text)) return undefined;
  const addressed = start.addressed || next.addressed;
  return {
    raw: `${start.raw.replace(/[\s.,!?…]+$/, "")} ${next.raw}`,
    text: `${start.text} ${next.text}`,
    ...(addressed ? { addressed } : {}),
  };
}

/** Goes after the rules (a macro may be called "test") and before the planner. */
export class FragmentResolver implements Resolver {
  readonly name = "fragments";

  async resolve(utterance: Utterance): Promise<Intent | undefined> {
    if (isCutOff(utterance.text))
      return { kind: "ignore", reason: "cut off: say the rest", cutOff: true };
    if (isChatter(utterance.text)) return { kind: "ignore", reason: "not a command" };
    return undefined;
  }
}
