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
| `$mod+Escape`, right-click, or say "stop" | cancel the running command |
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
| Shortcuts | new / close / reopen / next / previous tab, new window, reload, go back / forward, address bar, find, copy, cut, paste, select all, undo, redo, save, zoom in / out / reset, top, bottom, enter, escape ([src/intent/shortcuts.ts](src/intent/shortcuts.ts)) |
| Your own | `macros` in the settings |

Anything else goes to the planner (about 0.2 s with Gemma 4 E4B): "open a new tab and go to
github.com", "put the terminal next to firefox", "click the sign in button".

## Commands

```
voxwm toggle | on | off | stop | quit | restart
voxwm run <text>          run text as if spoken
voxwm confirm yes|no
voxwm status [--follow] [--format polybar|waybar|json|plain]
voxwm plan <text>         show the steps for a command, without doing it
voxwm windows             list the open windows on each workspace
voxwm transcribe <file>   run a recording through voice detection and Whisper
voxwm daemon [--dry-run] [--foreground] [--listen]
voxwm doctor              check tools, servers and models
voxwm fetch-models        download the Silero model (pinned, hash-checked)
voxwm config              print (and create) the settings file path
```

## Settings

`~/.config/voxwm/config.yaml`, created from [config.example.yaml](config.example.yaml) on first
run. Servers and models are only set there; nothing is hardcoded. Run `voxwm restart` after editing.

## Setup

```bash
npm ci                        # .npmrc disables dependency install scripts
ln -s "$PWD/src/main.ts" ~/.local/bin/voxwm
voxwm fetch-models
voxwm doctor
```

Requires Node 24+ (runs TypeScript directly), PipeWire, a whisper.cpp `whisper-server`
([contrib/whisper-server.service](contrib/whisper-server.service)) and Ollama with the models in
the settings. i3 needs `xdotool` and `maim`; Sway needs `wtype` and `grim`. Bar and key snippets:
[contrib/](contrib/).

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

## Code layout

| | |
|---|---|
| `src/actions/` | `schema.ts` every action as a zod schema; `handlers.ts` what each does and when it needs confirmation; `executor.ts` runs plans; `keys.ts` key combos |
| `src/desktop/` | `types.ts` the Desktop interfaces; `i3-compatible.ts` one window manager class for i3 and Sway; `x11.ts`, `wayland.ts` input and capture; `backends.ts` the only place that tells i3 from Sway |
| `src/audio/` | PipeWire capture, Silero VAD, the utterance segmenter |
| `src/intent/` | transcript cleanup, fixed-phrase rules, the Ollama planner, the router |
| `src/daemon/` | the daemon's state machine, `compose.ts` (builds everything from the settings) |
| `src/ipc/`, `src/status/` | the control socket and the bar formats |

**Add an action:** a schema in `actions/schema.ts` (listed in `StepSchema`) and a handler in
`actions/handlers.ts`; the compiler refuses a missing handler, and the planner's prompt and JSON
schema pick it up automatically. **Add a session type:** a `DesktopBackend` in `desktop/backends.ts`.
**Add a phrase:** a rule in `intent/rules.ts`, or a macro in the settings.

## Tests

```bash
npm test                  # unit tests
npm run test:integration  # synthesized speech (espeak-ng, RHVoice) → Silero → whisper-server → rules
npm run check             # tsc + biome
```

## Known limits

- Sway support is written but untested: `wtype` must be installed, and scrolling through Sway's
  `seat cursor` buttons is unverified.
- Single spoken letters ("press control shift T") are often misheard; Whisper heard espeak's T as D.
- The 2B vision model finds large targets but misses small text (it put the bar clock in the wrong
  place). Planned clicks move the pointer first and ask before clicking.
- The planner sees window titles and app names, not the screen, unless a step is a click.
