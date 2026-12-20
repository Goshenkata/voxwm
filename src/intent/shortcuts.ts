/**
 * Everyday shortcuts by name, so "copy", "new tab" or "zoom in" press keys instantly instead of
 * going to the planner. They work in most browsers and editors; per-app ones belong in macros.
 */
export interface Shortcut {
  readonly id: string;
  /** Matched against the whole normalized utterance. */
  readonly pattern: RegExp;
  readonly combos: readonly string[];
}

const the = "(?:the |a |this )?";

export const SHORTCUTS: readonly Shortcut[] = [
  { id: "new-tab", pattern: /^(?:open )?(?:a )?new tab$/, combos: ["ctrl+t"] },
  { id: "close-tab", pattern: new RegExp(`^close ${the}tab$`), combos: ["ctrl+w"] },
  {
    id: "reopen-tab",
    pattern: /^(?:reopen|restore|undo close) (?:the )?(?:last |closed )?tab$/,
    combos: ["ctrl+shift+t"],
  },
  {
    id: "next-tab",
    pattern: /^(?:go to |switch to )?(?:the )?(?:next|right) tab$/,
    combos: ["ctrl+Tab"],
  },
  {
    id: "previous-tab",
    pattern: /^(?:go to |switch to )?(?:the )?(?:previous|prev|left) tab$/,
    combos: ["ctrl+shift+Tab"],
  },
  { id: "new-window", pattern: /^(?:open )?(?:a )?new window$/, combos: ["ctrl+n"] },
  {
    id: "reload",
    pattern: new RegExp(`^(?:reload|refresh) ?${the}(?:page|tab)?$`),
    combos: ["F5"],
  },
  // "go back" / "go forward" are the history rule in rules.ts: the browser's own history when a
  // connected browser is in front, Alt+Left / Alt+Right elsewhere.
  {
    id: "address-bar",
    pattern: /^(?:focus |go to )?(?:the )?(?:address|url|location) bar$/,
    combos: ["ctrl+l"],
  },
  {
    id: "find",
    pattern: /^(?:find|search) (?:on |in )?(?:the |this )?page$|^find$/,
    combos: ["ctrl+f"],
  },
  {
    id: "copy",
    pattern: new RegExp(`^copy(?: ${the}(?:that|it|selection|text))?$`),
    combos: ["ctrl+c"],
  },
  {
    id: "cut",
    pattern: new RegExp(`^cut(?: ${the}(?:that|it|selection|text))?$`),
    combos: ["ctrl+x"],
  },
  { id: "paste", pattern: /^paste(?: (?:it|that|here))?$/, combos: ["ctrl+v"] },
  { id: "select-all", pattern: /^select (?:all|everything)$/, combos: ["ctrl+a"] },
  { id: "undo", pattern: /^undo(?: (?:that|it|this))?$/, combos: ["ctrl+z"] },
  { id: "redo", pattern: /^redo(?: (?:that|it|this))?$/, combos: ["ctrl+shift+z"] },
  {
    id: "save",
    pattern: new RegExp(`^save(?: ${the}(?:file|document|it|this))?$`),
    combos: ["ctrl+s"],
  },
  { id: "zoom-in", pattern: /^zoom in$/, combos: ["ctrl+plus"] },
  { id: "zoom-out", pattern: /^zoom out$/, combos: ["ctrl+minus"] },
  {
    id: "zoom-reset",
    pattern: /^(?:reset|normal) zoom$|^zoom (?:reset|normal)$/,
    combos: ["ctrl+0"],
  },
  {
    id: "top",
    pattern: /^(?:go to |scroll to )?(?:the )?top(?: of the page)?$/,
    combos: ["ctrl+Home"],
  },
  {
    id: "bottom",
    pattern: /^(?:go to |scroll to )?(?:the )?bottom(?: of the page)?$/,
    combos: ["ctrl+End"],
  },
  { id: "enter", pattern: /^(?:enter|submit|send it|confirm it)$/, combos: ["Return"] },
  { id: "escape", pattern: /^(?:escape|dismiss)$/, combos: ["Escape"] },
];
