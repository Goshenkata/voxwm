# voxwm

Local voice control for **i3** and **Sway**. Press a key, speak, and it switches workspaces, moves
windows, opens apps, presses shortcuts, types text or clicks what it sees. Everything runs on
your machine: Silero for voice detection, whisper.cpp for speech to text, Ollama for the rest.

```
mic ─pw-record─▶ Silero VAD ─▶ utterance ─▶ whisper-server ─▶ text
                                                               │
               ┌────────────── fixed phrases (instant) ◀──────┤
               │               "workspace 3", "focus left", "press ctrl t", macros
               │                                               │
               │               Ollama planner (JSON-schema constrained) ◀── anything else
               ▼
         steps ─▶ safety check / confirm ─▶ i3-msg | swaymsg, xdotool | wtype, vision click
```

## Use

| | |
|---|---|
| `$mod+c` or click the bar icon | listening on / off (the microphone is closed when off) |
| `$mod+Escape`, right-click, or say "stop" / "cancel that" | cancel the running command |
| "keep going" / "continue" | pick up the last request that stopped before it was done (for 2 minutes) |
| "yes" / "no" | answer a confirmation (planned Enter, destructive shortcuts or clicks) |
| "stop listening" | microphone off |

Bar icon: grey crossed-out mic = off, green = listening, yellow = hearing / thinking,
orange = acting, red = waiting for yes/no, or an error. The last thing heard or done shows next to it.

### Instant phrases (no AI, a few ms)

Any window phrase can name an open window by app or title; without one it acts on the focused window.

| | |
|---|---|
| Workspaces | "go to workspace three", "next / previous / last workspace" |
| Windows | "close firefox", "close this", "move this to the left", "move kitty right", "send firefox to workspace 2 (and follow)", "fullscreen kitty", "exit fullscreen", "make it float", "hide firefox", "tabbed", "make it wider" |
| Focus | "focus left", "switch to firefox", "go to the readme" (a title) |
| Apps | "open firefox" (installed desktop apps) |
| Overview | "what's open" (notification listing every workspace), also `voxwm windows` |
| Keys | "press control shift T", "press ctrl l then ctrl c", "page down", "scroll down 3" |
| Typing | "type hello world", "type ls and press enter" |
| Shortcuts | new / close / reopen / next / previous tab, new window, reload, address bar, find, copy, cut, paste, select all, undo, redo, save, zoom in / out / reset, top, bottom, enter, escape ([src/intent/shortcuts.ts](src/intent/shortcuts.ts)) |
| Your own | `macros` in the settings |

### Browsers (Firefox and Chromium, with the extension installed)

| | |
|---|---|
| Tabs by number | "tab 3", "go to tab number two", "first tab", "last tab" (tab 9 means the last, as in the browser) |
| Tabs by name | "go to the github tab", "switch to my email tab", "tab youtube" (focuses that browser window too) |
| Closing | "close the youtube tab" (only an exact or near-exact name, never a guess by meaning) |
| Addresses | "open github.com" (new tab), "go to archlinux dot org" (this tab) |
| Search | "search for arch linux wiki" (the browser's default search engine) |
| History | "go back", "go forward", "go back 2 pages", "go forward in history", "go back in firefox" (uses the browser extension when a connected browser is focused or named; falls back to `Alt+Left` / `Alt+Right` in other apps or when the extension isn't connected) |
| Media | "play", "pause", "resume", "next video", "previous song", "skip ahead 30 seconds", "rewind a minute", "mute", "unmute" (on the focused browser's video or audio through the extension or, in Chromium, the debugging port; `media: playing 1:23 / 4:05` shows under the window in `voxwm view`. With no browser in front or no media on the page it presses the system media keys; "next" uses the page's media session handler if voxwm saw it set, else `browser.media.next_key`. When the browser blocks a script from starting playback, voxwm presses the player's own play key (`browser.media.play_key`, YouTube's `k`) and checks that it plays; if it still won't, it reports an error. Firefox: allow autoplay for the site under Settings → Privacy & Security → Permissions → Autoplay) |
| Clicks | "click English", "click the sign in button", "click the search box" (found by name on the page, no screenshot) |

A tab name is matched as text first (Fuse.js), then by meaning with EmbeddingGemma through Ollama,
so "the videos tab" finds YouTube. A match needs a minimum similarity and a clear lead over the
second-best tab; otherwise the request goes to the planner, which also sees the focused window's
tabs and the page's buttons, links and fields, so "go to the talk page" or "open the edit history"
become clicks. Matching and clicking take about 0.1 s.

Page clicks go through Playwright in Chromium and through the extension in Firefox. The extension
runs a small script in the active tab only when voxwm asks, and returns element names only. Pages
a browser keeps from extensions (`about:` pages, the add-on store) fall back to the vision model.

Anything else goes to the planner (about 1 s with Gemma 4 E4B): "open a new tab and go to
github.com", "put the terminal next to firefox", "click the sign in button". Sentences with
several commands always go to the planner: "go to workspace 1, open a terminal and update the
system, then make firefox fullscreen".

### Agent sessions (Claude Code, Claude Desktop, Gemini CLI, Antigravity)

voxwm discovers live sessions from enabled `SessionProvider`s (configured under
`integrations.sessions`) and lists them under the window they live in:

| | |
|---|---|
| Switch by name | "go to the voice dictation session", "switch to the database conversation", "go to my billing chat", "go to session voxwm" |
| By app / topic | "switch to the claude session about the database" (optional provider narrowing; matched by title, folder, and meaning via EmbeddingGemma) |

Matching uses the same fuzzy-then-embedding chain as browser tabs (reusing `browser.embedding` by
default), with duplicate titles across providers resolved by focused window and current workspace.
Built-in providers:

- **`claude-code`:** reads live CLI sessions from `~/.claude/sessions/<pid>.json` (checking PID
  liveness and `/proc/<pid>/stat` start time; never reading `*.key` files), pairs them to kitty
  tabs/panes via kitty remote control, and focuses the tab, pane and OS window.
- **`claude-desktop`:** reads non-archived Code sessions from
  `~/.config/Claude/claude-code-sessions/<account>/<org>/local_*.json` (discovered via
  `os-entry-points.json` with a directory-scan fallback; never reads `config.json` or message
  contents), overlays live `busy`/`idle` status from `~/.claude/sessions/<pid>.json`, and switches
  directly via `claude-desktop "claude://code/continue?session=<id>&source=gnome_search"` plus
  window-manager focus.
- **`gemini-cli`:** detects interactive Gemini CLI panes in kitty (handling Node's
  `--max-old-space-size` relaunch argv and OSC window titles for `[ready]` / `[working]` /
  `[action required]`), reads metadata-only summaries from
  `~/.gemini/tmp/<slug>/chats/session-*.jsonl` (never message contents), and focuses the kitty
  tab, pane and OS window. No voice target is added by default since Gemini CLI's voice mode is
  experimental and off by default.
- **`agy`:** detects interactive Antigravity CLI (`agy`) panes in kitty, maps each running PID to
  its conversation via `/proc/<pid>/fd` (`~/.gemini/antigravity-cli/presence/<uuid>.lock`), reads
  titles/folders/status read-only from `conversation_summaries.db`, and focuses the kitty tab,
  pane and OS window.
- **`antigravity-desktop`:** lists recent unarchived conversations from
  `~/.gemini/antigravity/conversation_summaries.db` under the Antigravity Desktop window
  (`antigravity-app`), marks the active conversation `[current]` from the truncated window title,
  and switches via the conversation picker (`ctrl+k`, type title, `Return`).

### VS Code (with the companion extension)

After `voxwm vscode install` and a restart of VS Code, `voxwm view` lists each window's folder and
open editors (`editor: src/daemon/rounds.ts [current:12]`), and while a VS Code window is focused:

- "open rounds dot ts", "open the readme", "open main.ts at line 40": opens the best match among
  the workspace's files, preferring an open editor (so it also switches editors).
- "go to line 120", "go to the function runRounds" (symbols need a language server running).
- Dictation into the Claude Code panel, when the panel is the active editor tab: voxwm focuses its
  input, presses its dictation key (Ctrl+D) and, when you stop, Return. See `claude_voice` in the settings.


`voxwm view` prints it: the system (distribution, package managers, terminal, browser, editor),
then every workspace with its windows (position, focus, tabbed/stacked, floating), and under each
window what its **integration** knows:

```
Workspace 9 (current):
  firefox "Adele - YouTube — Mozilla Firefox" (right, focused)
      tab 1: Adele - YouTube (youtube.com) [current]
      [1] textbox "Search" = "adele"
      [2] button "Search"
      [3] link "Adele - Someone Like You (Official Music Video) 4 minutes, 4"
  kitty "~" (left)
```

- **Every window:** position, share of the screen ("40% wide"), tabbed/stacked group, floating.
  Resize by voice: "make this bigger", "make firefox smaller", "make it wider by 20 percent",
  "make the terminal 30 percent wide", "make this take up 70 percent of the screen" (instant),
  or "give the browser most of the screen" (AI).
- **Browser:** each window's tabs (12 at most), and the focused page's buttons, links and fields
  (40), numbered for the one view: `[3] link "…"`, `[1] textbox "Search" = "adele"` (a field's
  value is shown, never a password's). The on-screen ones come first, top to bottom. The planner
  acts on them by number (`click`, `type`, `key`, `scroll` with a `ref`, and `select`), which
  works in Chromium (CDP) and Firefox (the extension). A number only lasts until the next view; a
  stale one fails with a clear error and the planner looks again. Naming an item by its text still
  works too. The Firefox extension needs `voxwm browser install` again after this update.
- **kitty:** the working directory, the running command, or at the prompt the last command, its
  exit code and the last 10 lines of its output (3 for terminals not in front). Full-screen
  programs (vim, htop) show only their name. So "that folder doesn't exist, list /etc instead" or
  "run that again with sudo" work, and "quit vim" presses Escape and types `:q` instead of
  closing the terminal. Needs kitty's remote control, see [kitty setup](#kitty-setup).
- **Agent sessions:** under each host window, one line per live session
  (`<kind>: "<title>" [<status>][ [current]] in <~/cwd>`, e.g. `claude session: "…" [idle] in ~/.pi`).
  Configured under `integrations.sessions`.

- **Chat windows with their own voice input (Claude Code):** voxwm doesn't type or act on what
  you say there. When you start talking it presses Claude Code's push-to-talk key, and presses it
  again when you stop (after a 1.2 s pause), so Claude records and transcribes it itself. That
  needs Claude Code in tap mode with a combo key, which starts recording on the first press
  (hold mode waits for key repeat, 600 ms on Sway, and loses your first words):
  `"voice": {"enabled": true, "mode": "tap", "autoSubmit": true}` in `~/.claude/settings.json`
  and `{"bindings": [{"context": "Chat", "bindings": {"meta+k": "voice:pushToTalk"}}]}` in
  `~/.claude/keybindings.json`; voxwm presses Alt+K. With autoSubmit Claude sends it on the
  second press (3 words or more). Start with the
  command word to control the desktop instead, "computer, go to workspace 2": voxwm presses
  Escape to throw Claude's recording away and runs the command. "stop listening" works too.
  In Claude Desktop voxwm presses the composer's dictation shortcut, Ctrl+D (the app's
  `toggle_dictation`), when you start and stop talking, then Enter, since Desktop's dictation
  only fills in the message box. In Antigravity CLI (`agy`) voxwm toggles F5, waits briefly
  (`after_delay_ms: 1000`) for `agy`'s "Finishing up..." flush, and presses Return (Escape
  cancels); in Antigravity Desktop (`antigravity-app`) it toggles Ctrl+M and presses Return
  (on cancel, it stops with Ctrl+M, waits `cancel_delay_ms: 600`, and clears the box with
  Ctrl+A + BackSpace). Other apps go in the settings'
  `dictation.targets`, with a key to hold, a key to press at start and stop, or neither.

Limits are in the settings' `integrations` section. Terminal output goes to the local Ollama
model only, but it is in the prompt, so anything printed in a terminal (a token, a password
echoed by mistake) is too.

`launch` waits for the new window (up to 5 s) and can place it ("open a terminal on the right").
Multi-step requests run in rounds of look, act, check. When later steps depend on what it can't
see yet (search results), the planner says what's left; voxwm runs the first steps, waits for the
page to settle, looks at the desktop again and asks the planner, with what was done so far, to
judge the result and plan the rest. A finish after a click is checked with one more look.
"play some Adele on YouTube" opens the results (a fixed phrase), then the planner clicks a video,
sees it paused, plays it, and sees it playing. It gives up after `agent.max_rounds` (8) rounds,
`agent.time_budget_ms` (45 s), the same steps on the same screen, or two failed rounds in a row,
and then a notification says what's left; "keep going" tries again from there.

While a request runs, the newest thing you say waits its turn. A fixed command ("go back") cancels
a request that has been running for 5 seconds (`agent.interrupt_after_ms`) and runs at once.
A command cut off by a pause ("go to workspace" … "three") waits 4 seconds for the rest, and
greetings, "okay" and the like do nothing. "Jarvis" or "computer" may start any command
(`dictation.command_word`).

## Commands

```
voxwm toggle | on | off | stop | quit | restart
voxwm run <text>          run text as if spoken
voxwm confirm yes|no
voxwm status [--follow] [--format polybar|waybar|json|plain]
voxwm plan <text>         show the steps for a command, without doing it
voxwm windows             list the open windows on each workspace
voxwm view                what the planner sees: system, windows, tabs, page items, terminals
voxwm transcribe <file>   run a recording through voice detection and Whisper
voxwm daemon [--dry-run] [--foreground] [--listen]
voxwm doctor              check tools, servers and models
voxwm fetch-models        download the Silero model (pinned, hash-checked)
voxwm config              print (and create) the settings file path
voxwm browser install [--chromium-flags]   set up the browser extensions and native messaging
voxwm browser tabs        list the tabs of every connected browser
voxwm vscode install [--code <cmd>] [--extensions-dir <dir>]   pack the companion extension and install it
```

Turning voxwm on loads the speech and planner models (about 3-7 s each). After it has been off for
3 minutes they're unloaded, freeing the GPU for other programs; see `models` in the settings.

## Settings

`~/.config/voxwm/config.yaml`, created from [config.example.yaml](config.example.yaml) on first
run. Servers and models are only set there; nothing is hardcoded. Run `voxwm restart` after editing.
Logs go to systemd-journald by default (`log.journal: true`): `journalctl --user -t voxwm -f`
(or `journalctl --user -t voxwm --since "5 min ago"`). Every line of a request carries a short `req`
id, so `journalctl --user -t voxwm | grep req=<id>` shows one request end to end. Set `log.file`
(or set `log.journal: false` to default to `~/.local/state/voxwm/daemon.log`) if you also want a
log file.

## Setup

```bash
npm ci                        # .npmrc disables dependency install scripts
ln -s "$PWD/src/main.ts" ~/.local/bin/voxwm
voxwm fetch-models
voxwm doctor
```

Requires Node 24+ (runs TypeScript directly), PipeWire, a whisper.cpp `whisper-server`
([contrib/whisper-server.service](contrib/whisper-server.service)) and Ollama with the models in
the settings. i3 needs `xdotool` and `maim`; Sway needs `wtype`, `grim` and `ydotool` (see Sway scrolling below). Bar and key snippets:
[contrib/](contrib/).

### Sway scrolling

Sway's own emulated wheel moves a page by a pixel or two, so on Sway voxwm scrolls through
ydotool's virtual mouse. ydotoold needs `/dev/uinput`; this rule opens it to the user logged in at
the screen only (joining the `input` group would also let your programs read every keyboard):

```bash
sudo pacman -S ydotool
echo 'KERNEL=="uinput", SUBSYSTEM=="misc", TAG+="uaccess", OPTIONS+="static_node=uinput"' | sudo tee /etc/udev/rules.d/60-uinput-uaccess.rules
echo uinput | sudo tee /etc/modules-load.d/uinput.conf
sudo modprobe uinput && sudo udevadm control --reload && sudo udevadm trigger --action=add --name-match=uinput
systemctl --user enable --now ydotool
```

`voxwm doctor` checks that ydotoold is running.

### Browser setup

```bash
voxwm browser install --chromium-flags
```

This builds both extensions under `~/.local/share/voxwm/extension/`, registers the native-messaging
host for Firefox, Chromium and Chrome, and (with `--chromium-flags`) adds to
`~/.config/chromium-flags.conf`:

```
--remote-debugging-port=9222
--remote-debugging-address=127.0.0.1
--load-extension=/home/<you>/.local/share/voxwm/extension/chromium
```

**Firefox** only loads unsigned add-ons from its system folder, so it needs one root command (again
after each add-on update), then a Firefox restart and, if it asks, enabling "voxwm" in Add-ons. The
Firefox add-on has access to all sites, which page clicks need:

```bash
sudo install -Dm644 ~/.local/share/voxwm/extension/voxwm-firefox.xpi "/usr/lib/mozilla/extensions/{ec8030f7-c20a-464f-9b0e-13a3a9e97384}/voxwm@voxwm.local.xpi"
```

After updating voxwm with new extension features (such as history navigation), re-run
`voxwm browser install`, reload the extension in Chromium (or restart Chromium), and re-run the
`sudo install` command above + restart Firefox.

Page clicks need Chromium's debugging port (`browser.cdp_url`), which voxwm reaches with
Playwright. **That port works with your normal profile, so while Chromium runs, any program on this
computer can control it with all your logins.** Remove the two `--remote-debugging-*` lines to turn
it off; tabs keep working through the extension.

The embedding model is set in `browser.embedding` (`ollama pull embeddinggemma`); leave that
section out to match tab names as text only.

### kitty setup

Add to `~/.config/kitty/kitty.conf`, then restart kitty:

```
allow_remote_control socket-only
listen_on unix:${XDG_RUNTIME_DIR}/kitty
```

kitty then listens on `$XDG_RUNTIME_DIR/kitty-<pid>`, which only your user can open. Any program
running as you can read and type into your terminals through it (much as ydotool already allows
typing anywhere). `socket-only` refuses the same requests from programs inside the terminal, such
as a remote shell or a file printed with `cat`.

### VS Code setup

`voxwm vscode install` packs `extension-vscode/` (two plain JavaScript files, no build) as a
`.vsix` in `~/.local/share/voxwm/extension/` and installs it with `code --install-extension`
(`--code codium` for VSCodium). Copying the folder into `~/.vscode/extensions/` by hand doesn't
work: VS Code marks extensions missing from its own `extensions.json` as removed. Reload open
windows (Developer: Reload Window) to start it there. Each window then listens on
`$XDG_RUNTIME_DIR/voxwm-vscode-<pid>.sock` (mode 0600, your user only). The extension reads open
editors, folder and file names, never file contents; the one command it will run for voxwm is the
focus command of a chat panel (a fixed list). Windows are paired with the window manager's by the
active file and folder in the title, so keep VS Code's default `window.title`.

## Planner models

`node scripts/bench-planner.ts <model>[@think=false] ...` runs 18 requests the fixed phrases don't
cover against a fixed desktop. On an RTX 4070 laptop GPU (8 GB) with 38 GB RAM:

| model | correct | median | load | fits on GPU |
|---|---|---|---|---|
| qwen3-vl:2b-instruct | 10/18 | 0.14 s | 3 s | yes |
| gemma4:e2b | 14/18 | 0.14 s | 3 s | yes |
| gemma4:e4b | 15/18 | 0.17 s | 3 s | yes |
| qwen3.5:9b (think off) | 15/18 | 1.1 s | 7 s | 76% |
| qwen3.6:35b-a3b (think off) | 18/18 | 1.7 s | 33 s | 20% |
| qwen4:latest, Qwen4 35B-A3B MoE (think off) | 18/18 | 2.8 s | 21 s | 24% |

## Speech models

`node scripts/bench-stt.ts <label>=<url> ...` sends 30 commands full of technical words, spoken by
espeak-ng and RHVoice, to each whisper-server with three prompts: none, the settings' prompt, and a
word list of apps and tools. A term counts when it comes back spelled right. Same machine:

| model | prompt | terms right | terms not in the list | phrases perfect | median | GPU memory |
|---|---|---|---|---|---|---|
| ggml-small | none | 60/90 | 7/14 | 33/60 | 54 ms | 0.9 GB |
| ggml-small | word list | 72/90 | 7/14 | 43/60 | 60 ms | 0.9 GB |
| ggml-large-v3-turbo-q5_0 | none | 68/90 | 10/14 | 39/60 | 108 ms | 0.9 GB |
| **ggml-large-v3-turbo-q5_0** | **word list** | **75/90** | **10/14** | **45/60** | **114 ms** | **0.9 GB** |

The word list helps both; turbo also gets more of the words the list doesn't name, and small with a
long prompt sometimes runs words together ("TypeAlarmableGemma4"). Several remaining misses are the
synthesized voices mispronouncing words (RHVoice says "jithub"), so real speech may score
differently.

Whisper's `whisper.prompt` is a spelling and style hint (recent-context text, up to ~224 tokens),
not instructions. On 144 clean and noisy clips (36 desktop commands × RHVoice `slt` and
`espeak-ng`), a natural sentence containing your terms beat a bare word list and no prompt
(8.67% WER and 102/144 exact vs 9.89% / 98 for the word list and 13.67% / 84 with no prompt;
greedy decoding at 116 ms median also beat `beam_size: 5` on noisy clips, 10.22% vs 11.78% WER,
though `beam_size: 5` improved clean clips slightly from 7.11% to 6.44%). Note that text dictated
into Claude Code or Claude Desktop comes from Claude's own (cloud) dictation, not from local
Whisper.

## Code layout

| | |
|---|---|
| `src/actions/` | `schema.ts` every action as a zod schema; `handlers.ts` what each does and when it needs confirmation; `executor.ts` runs plans; `keys.ts` key combos |
| `src/desktop/` | `types.ts` the Desktop interfaces; `i3-compatible.ts` one window manager class for i3 and Sway; `x11.ts`, `wayland.ts` input and capture; `backends.ts` the only place that tells i3 from Sway |
| `src/audio/` | PipeWire capture, Silero VAD, the utterance segmenter |
| `src/intent/` | transcript cleanup, fixed-phrase rules, the Ollama planner, the router |
| `src/integrations/` | `types.ts` the `WindowIntegration` interface; `view.ts` the planner's desktop view; one file per kind of app (`browser.ts`, `kitty.ts`, …) |
| `src/sessions/` | `types.ts` the `SessionProvider` & `SessionServices` interfaces; `registry.ts` multi-provider lookup & matching; `integration.ts` view lines; providers (`claude.ts`, …) |
| `src/apps/` | the app catalog, role apps (terminal, browser), system facts for the planner |
| `src/daemon/` | the daemon's state machine, `rounds.ts` (plan, run, look, plan again), `compose.ts` (builds everything from the settings) |
| `src/browser/` | `types.ts` the browser interfaces; `host.ts` the native-messaging host the extension starts; `bridge.ts` voxwm's side of it; `match.ts` text and embedding tab matching; `page.ts` Playwright page clicks; `install.ts` |
| `extension-vscode/` | the VS Code companion extension (`extension.js`, `package.json`); `src/integrations/vscode.ts` is voxwm's side |
| `extension/` | one `background.js` for both browsers, a manifest for each |
| `src/ipc/`, `src/status/` | the control socket and the bar formats |

**Add an action:** a schema in `actions/schema.ts` (listed in `StepSchema`) and a handler in
`actions/handlers.ts`; the compiler refuses a missing handler, and the planner's prompt and JSON
schema pick it up automatically. **Add a session type:** a `DesktopBackend` in `desktop/backends.ts`.
**Add a phrase:** a rule in `intent/rules.ts`, or a macro in the settings. **Teach voxwm about an app:** a `WindowIntegration` in `src/integrations/` (lines under its windows, and optionally taking dictation), added to the list in `daemon/compose.ts`. **Add an agent session provider:** implement `SessionProvider` in `src/sessions/`, add its config block in `config/schema.ts`, and register it in `daemon/compose.ts`.

## Tests

```bash
npm test                  # unit tests
npm run test:integration  # synthesized speech (espeak-ng, RHVoice) → Silero → whisper-server → rules
npm run check             # tsc + biome
```

## Known limits

- On Sway, window, workspace, key, typing, scrolling and browser commands are tested live.
- Scrolling (both sessions) goes to the window under the mouse pointer, not necessarily the
  focused one.
- A click by name that matches nothing falls back to the vision model, which may click its best
  guess without asking when the command was a fixed phrase ("click …").
- "tab 3", addresses and searches act on the focused browser; when no browser is focused and both
  are open, voxwm picks one of them, not necessarily the one you used last. Tab names are searched
  in every open browser.
- Single spoken letters ("press control shift T") are often misheard; Whisper heard espeak's T as D.
- The 2B vision model finds large targets but misses small text (it put the bar clock in the wrong
  place). Planned clicks move the pointer first and ask before clicking.
- The planner sees window titles and app names, not the screen, unless a step is a click.
- Firefox can block YouTube from starting even on real key presses and clicks; until autoplay is
  allowed for the site, "play" there fails with an error (Chromium plays).
- With no browser window in front, "play" and "pause" press the system media keys, which reach
  whatever is playing anywhere (a video in another workspace's browser too).
