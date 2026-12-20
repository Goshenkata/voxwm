import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { EXAMPLE_CONFIG, parseConfig } from "../src/config/load.ts";
import { FORMATTERS } from "../src/status/format.ts";

const example = async () => parse(await readFile(EXAMPLE_CONFIG, "utf8"));

describe("settings", () => {
  it("has media keys for players without a media session handler, checked as key combos", async () => {
    const raw = await example();
    expect(parseConfig(raw).browser.media).toEqual({
      next_key: "shift+n",
      previous_key: "shift+p",
      play_key: "k",
    });
    expect(() =>
      parseConfig({ ...raw, browser: { ...raw.browser, media: { next_key: "nope nope" } } }),
    ).toThrow();
  });

  it("the example file is valid and expands ~", async () => {
    const config = parseConfig(await example());
    expect(config.whisper.url).toBe("http://127.0.0.1:8178");
    expect(config.vad.model.startsWith(homedir())).toBe(true);
    expect(config.integrations.sessions.enabled).toBe(true);
    expect(config.integrations.sessions.per_provider).toBe(12);
    expect(config.integrations.sessions.claude_code.dir.startsWith(homedir())).toBe(true);
    expect(config.integrations.sessions.claude_desktop.dir.startsWith(homedir())).toBe(true);
    expect(config.integrations.sessions.claude_desktop.config_dir.startsWith(homedir())).toBe(true);
    expect(config.integrations.sessions.gemini_cli.dir.startsWith(homedir())).toBe(true);
    expect(config.integrations.sessions.agy.dir.startsWith(homedir())).toBe(true);
    expect(config.integrations.sessions.antigravity_desktop.dir.startsWith(homedir())).toBe(true);
    expect(
      config.integrations.sessions.antigravity_desktop.projects_dir.startsWith(homedir()),
    ).toBe(true);
    expect(config.macros).toEqual([]); // examples are commented out
  });

  it("requires servers and models instead of assuming them", () => {
    expect(() => parseConfig({})).toThrow(/whisper[\s\S]*ollama|ollama[\s\S]*whisper/);
  });

  it("treats empty YAML sections as unset", async () => {
    const raw = { ...(await example()), audio: null, apps: null };
    expect(() => parseConfig(raw)).not.toThrow();
  });

  it("rejects typos in a section and bad macro steps, naming the field", async () => {
    const base = await example();
    expect(() => parseConfig({ ...base, vad: { ...base.vad, min_silense_ms: 900 } })).toThrow(
      /min_silense_ms/,
    );
    const badMacro = {
      ...base,
      macros: [{ phrase: "x", steps: [{ action: "key", combos: ["banana"] }] }],
    };
    expect(() => parseConfig(badMacro)).toThrow(/macros/);
  });
});

describe("status formats", () => {
  const colors = {
    off: "#111",
    listening: "#0f0",
    busy: "#ff0",
    acting: "#f80",
    attention: "#f00",
  };
  const status = { phase: "listening" as const, message: "50% done", updatedAt: 0 };

  it("polybar colours the mic and escapes %", () => {
    expect(FORMATTERS.polybar(status, colors)).toBe("%{F#0f0}\uf130%{F-} 50%% done");
    expect(FORMATTERS.polybar(undefined, colors)).toBe("%{F#111}\uf131%{F-}");
  });

  it("waybar gets JSON with a CSS class per phase", () => {
    const out = JSON.parse(FORMATTERS.waybar({ ...status, message: "<b>" }, colors));
    expect(out.class).toBe("listening");
    expect(out.text).toContain("&lt;b&gt;");
  });
});
