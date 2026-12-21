import { describe, expect, it } from "vitest";
import {
  findAppWindow,
  findWindow,
  hasWindowQualifier,
  parseWindowQuery,
} from "../src/intent/windows.ts";
import { fakeApps, windowInfo } from "./helpers.ts";

describe("parseWindowQuery and spatial/inactive/workspace window targeting", () => {
  const leftFf = windowInfo({
    id: 10,
    app: "firefox",
    title: "YouTube — Mozilla Firefox",
    workspace: "1",
    focused: false,
    rect: { x: 0, y: 0, width: 960, height: 1200 },
  });
  const rightFf = windowInfo({
    id: 11,
    app: "firefox",
    title: "GitHub — Mozilla Firefox",
    workspace: "1",
    focused: true,
    rect: { x: 960, y: 0, width: 960, height: 1200 },
  });
  const topKitty = windowInfo({
    id: 20,
    app: "kitty",
    title: "zsh",
    workspace: "1",
    focused: false,
    rect: { x: 0, y: 0, width: 1920, height: 600 },
  });
  const ws2Kitty = windowInfo({
    id: 21,
    app: "kitty",
    title: "zsh",
    workspace: "2",
    focused: false,
    rect: { x: 0, y: 0, width: 1920, height: 1200 },
  });

  it("parses spatial, other, and workspace qualifiers", () => {
    expect(parseWindowQuery("the firefox on the left")).toEqual({
      base: "firefox",
      position: "left",
      other: false,
    });
    expect(parseWindowQuery("the other firefox")).toEqual({
      base: "firefox",
      other: true,
    });
    expect(parseWindowQuery("the terminal on workspace two")).toEqual({
      base: "terminal",
      other: false,
      workspace: "2",
    });
    expect(parseWindowQuery("the window on the right")).toEqual({
      base: "",
      position: "right",
      other: false,
    });
    expect(hasWindowQualifier("firefox")).toBe(false);
    expect(hasWindowQualifier("firefox on the left")).toBe(true);
  });

  it("picks the exact left/right/other Firefox even when preferFocused is true", () => {
    const windows = [leftFf, rightFf];
    expect(findWindow("firefox on the left", windows, { preferFocused: true })?.id).toBe(10);
    expect(findWindow("firefox on the right", windows, { preferFocused: false })?.id).toBe(11);
    expect(findWindow("the other firefox", windows, { preferFocused: true })?.id).toBe(10);
    expect(findWindow("the window on the left", windows, { preferFocused: true })?.id).toBe(10);
  });

  it("resolves role aliases (terminal -> kitty) while preserving workspace qualifiers", () => {
    const { apps } = fakeApps();
    const windows = [rightFf, topKitty, ws2Kitty];
    expect(
      findAppWindow("the terminal on workspace 2", windows, apps, { preferFocused: true })?.id,
    ).toBe(21);
    expect(
      findAppWindow("the terminal on workspace one", windows, apps, { preferFocused: true })?.id,
    ).toBe(20);
  });
});
