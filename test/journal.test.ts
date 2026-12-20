import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { createJournalSink, formatJournalLine, pinoLevelToSyslog } from "../src/util/journal.ts";

describe("journald formatting", () => {
  it("maps Pino numeric levels to RFC 5424 syslog priorities", () => {
    expect(pinoLevelToSyslog(10)).toBe(7); // trace -> debug
    expect(pinoLevelToSyslog(20)).toBe(7); // debug -> debug
    expect(pinoLevelToSyslog(30)).toBe(6); // info -> info
    expect(pinoLevelToSyslog(40)).toBe(4); // warn -> warning
    expect(pinoLevelToSyslog(50)).toBe(3); // error -> err
    expect(pinoLevelToSyslog(60)).toBe(2); // fatal -> crit
  });

  it("formats Pino JSON lines with syslog prefix and omits journald-native metadata", () => {
    const line = JSON.stringify({
      level: 30,
      time: 1797768414964,
      pid: 1234,
      hostname: "arch",
      target: "Antigravity",
      app: "antigravity-app",
      workspace: "2",
      msg: "handed off",
    });
    expect(formatJournalLine(line)).toBe(
      '<6>handed off target="Antigravity" app="antigravity-app" workspace="2"',
    );
  });

  it("flattens embedded newlines and falls back safely for non-JSON lines", () => {
    const errLine = JSON.stringify({
      level: 50,
      msg: "command failed\nline 2",
      detail: "a\nb",
    });
    expect(formatJournalLine(errLine)).toBe('<3>command failed line 2 detail="a\\nb"');
    expect(formatJournalLine("plain text line")).toBe("<6>plain text line");
    expect(formatJournalLine("   ")).toBe("");
  });
});

describe("createJournalSink", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("pipes Pino logs through the configured sink process and flushes on close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-journal-"));
    dirs.push(dir);
    const outFile = join(dir, "captured.log");
    const sink = createJournalSink({
      command: process.execPath,
      args: [
        "-e",
        `const fs = require("node:fs"); const chunks = []; process.stdin.on("data", c => chunks.push(c)); process.stdin.on("end", () => fs.writeFileSync(${JSON.stringify(outFile)}, Buffer.concat(chunks)));`,
      ],
    });
    const log = pino({ level: "debug" }, sink.stream);
    log.info({ raw: "Go to workspace 1.", addressed: false, ms: 120 }, "heard");
    log.warn({ text: "unknown" }, "command failed");
    await sink.close();

    const captured = (await readFile(outFile, "utf8")).trim().split("\n");
    expect(captured).toEqual([
      '<6>heard raw="Go to workspace 1." addressed=false ms=120',
      '<4>command failed text="unknown"',
    ]);
  });

  it("degrades silently when systemd-cat is missing", async () => {
    const sink = createJournalSink({ command: "/nonexistent/voxwm-systemd-cat" });
    const log = pino({ level: "info" }, sink.stream);
    log.info("should not throw");
    await expect(sink.close()).resolves.toBeUndefined();
  });
});
