import { homedir } from "node:os";
import { join } from "node:path";

function xdg(variable: string, fallback: string): string {
  return process.env[variable] || join(homedir(), fallback);
}

const runtimeDir = () => process.env.XDG_RUNTIME_DIR || `/tmp/voxwm-${process.getuid?.() ?? 0}`;

export const paths = {
  configDir: () => join(xdg("XDG_CONFIG_HOME", ".config"), "voxwm"),
  configFile: () => join(paths.configDir(), "config.yaml"),
  dataDir: () => join(xdg("XDG_DATA_HOME", ".local/share"), "voxwm"),
  stateDir: () => join(xdg("XDG_STATE_HOME", ".local/state"), "voxwm"),
  /** The control socket; VOXWM_SOCKET overrides it (tests, a second instance). */
  socket: () => process.env.VOXWM_SOCKET || join(runtimeDir(), "voxwm.sock"),
  /** Where browser bridges listen: one `voxwm-browser-<name>[-<pid>].sock` per running browser. */
  browserSocketDir: () => process.env.VOXWM_BROWSER_DIR || runtimeDir(),
  /** Default RAM-backed directory for opt-in voice clip recording (`/tmp` is tmpfs on Arch). */
  clipsDir: () => join("/tmp", `voxwm-clips-${process.getuid?.() ?? 0}`),
};

/** Expands a leading `~/` so settings can name files in the home folder. */
export function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** Shortens a leading home directory path to `~` for display and matching. */
export function contractHome(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
